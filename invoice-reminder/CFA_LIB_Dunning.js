/**
 * @NApiVersion 2.1
 * @NModuleScope SameAccount
 *
 *
 * Every entry point (invoice-created user event, daily Map/Reduce, manual
 * workflow button) calls into this module, so automated and manual emails are
 * built, sent and recorded the same way.
 *
 * State lives on the invoice (no separate log record):
 *   custbody_cfa_dunning_level      last dunning level sent (list/record)
 *   custbody_cfa_dunning_last_days  threshold in days of that level (integer snapshot,
 *                                   survives the level being edited or inactivated)
 *   custbody_cfa_dunning_last_sent  date of the last notice
 *   custbody_cfa_dunning_count      total notices sent
 * Sent emails are also kept natively as Message records on the invoice
 * (email.send with relatedRecords), so the Communication subtab is the history.
 */
define(['N/email', 'N/format', 'N/log', 'N/record', 'N/render', 'N/search'], (email, format, log, record, render, search) => {
    //this record type is used to store the dunning levels and their settings
    const DUNNING_LEVEL_RECORD = 'customrecord_cfa_dunning_level';
    const MILLISECONDS_PER_DAY = 86400000;
    const MaximumEmailCopyRecipients = 10; // email.send limit

    const LEVEL_FIELD = {
        DAYS: 'custrecord_cfa_dunning_days',
        TEMPLATE_ID: 'custrecord_cfa_dunning_template_id',
        REPEAT_DAYS: 'custrecord_cfa_dunning_repeat_days',
    };

    const INVOICE_FIELD = {
        //use to determine the dunning level to send(for exmple 30/60/90 days)
        LEVEL: 'custbody_cfa_dunning_level',
        
        LAST_LEVEL_DAYS: 'custbody_cfa_dunning_last_days',
        LAST_SENT_DATE: 'custbody_cfa_dunning_last_sent',
        SEND_COUNT: 'custbody_cfa_dunning_count',
    };

    const CONTACT_DUNNING_FIELD = 'custentity_cfa_dunning_contact';

    const SEND_STATUS = {
        SENT: 'SENT',
        SKIPPED: 'SKIPPED',
        ERROR: 'ERROR',
    };

    let cachedDunningLevels = null;

    /**
     * Active dunning levels sorted ascending by threshold days.
     * Cached for the lifetime of the script execution.
     */
    const getDunningLevels = () => {
        if (cachedDunningLevels) {
            return cachedDunningLevels;
        }

        const dunningLevels = [];

        search
            .create({
                type: DUNNING_LEVEL_RECORD,
                filters: [['isinactive', 'is', 'F']],
                columns: [
                    search.createColumn({ name: LEVEL_FIELD.DAYS, sort: search.Sort.ASC }),
                    LEVEL_FIELD.TEMPLATE_ID,
                    LEVEL_FIELD.REPEAT_DAYS,
                    'name',
                ],
            })
            .run()
            .each((searchResult) => {
                dunningLevels.push({
                    id: searchResult.id,
                    name: searchResult.getValue('name'),
                    days: Number(searchResult.getValue(LEVEL_FIELD.DAYS)),
                    templateId: Number(searchResult.getValue(LEVEL_FIELD.TEMPLATE_ID)),
                    repeatDays: Number(searchResult.getValue(LEVEL_FIELD.REPEAT_DAYS)) || 0,
                });
                return true;
            });

        cachedDunningLevels = dunningLevels;
        return cachedDunningLevels;
    };

    /**
     * Highest level whose threshold has been reached. Because it is "highest
     * reached" and not "equals", missed runs catch up, an invoice that is 95 days
     * late gets only the 90 day notice, and a top level of 120 acts as "120+".
     */
    const pickDunningLevel = (dunningLevels, daysOverdue) => {
        const reachedLevels = dunningLevels.filter((dunningLevel) => dunningLevel.days <= daysOverdue);
        return reachedLevels.length ? reachedLevels[reachedLevels.length - 1] : null;
    };

    const parseDateText = (dateText) => (dateText ? format.parse({ value: dateText, type: format.Type.DATE }) : null);

    // Whole calendar days, immune to daylight saving shifts.
    const toDayNumber = (date) => Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / MILLISECONDS_PER_DAY);

    const countDaysBetween = (earlierDate, laterDate) => toDayNumber(laterDate) - toDayNumber(earlierDate);

    /**
     * Decides whether the picked level needs a notice today.
     *  - never dunned                          -> send
     *  - picked level is above the last sent   -> send (a new level was reached)
     *  - same level and it repeats             -> send once the repeat window elapsed
     * Comparing thresholds instead of record IDs keeps this correct when levels
     * are added, inactivated or retired.
     */
    const shouldSendDunning = ({ dunningLevel, lastLevelDays, lastSentDate, today }) => {
        if (!lastLevelDays) {
            return true;
        }
        if (dunningLevel.days > lastLevelDays) {
            return true;
        }
        if (dunningLevel.days === lastLevelDays && dunningLevel.repeatDays > 0 && lastSentDate) {
            return countDaysBetween(lastSentDate, today) >= dunningLevel.repeatDays;
        }
        return false;
    };

    /**
     * Primary email is the TO (the customer's internal ID is passed to email.send).
     * Every active contact flagged as a dunning contact is a CC, de-duplicated
     * against the primary address.
     */
    const getRecipients = (customerId) => {
        const customerFields = search.lookupFields({
            type: search.Type.CUSTOMER,
            id: customerId,
            columns: ['email'],
        });
        const primaryEmail = (customerFields.email || '').trim().toLowerCase();
        const carbonCopyAddresses = new Set();

        search
            .create({
                type: search.Type.CONTACT,
                filters: [
                    ['company', 'anyof', customerId],
                    'AND',
                    [CONTACT_DUNNING_FIELD, 'is', 'T'],
                    'AND',
                    ['isinactive', 'is', 'F'],
                    'AND',
                    ['email', 'isnotempty', ''],
                ],
                columns: ['email'],
            })
            .run()
            .each((searchResult) => {
                const contactEmail = searchResult.getValue('email').trim().toLowerCase();
                if (contactEmail !== primaryEmail) {
                    carbonCopyAddresses.add(contactEmail);
                }
                return carbonCopyAddresses.size < MaximumEmailCopyRecipients;
            });

        return { primaryEmail, carbonCopyAddresses: [...carbonCopyAddresses] };
    };

    /**
     * Merges the template, renders the invoice PDF and sends one email.
     * Throws if the merge, render or send fails.
     */
    const sendInvoiceEmail = ({ invoiceId, customerId, templateId, authorId, testRecipientEmail = null }) => {
        const { primaryEmail, carbonCopyAddresses } = getRecipients(customerId);

        if (!primaryEmail && !testRecipientEmail) {
            return { status: SEND_STATUS.SKIPPED, reason: 'Customer has no primary email address.' };
        }

        const mergedEmail = render.mergeEmail({
            templateId,
            entity: { type: 'customer', id: customerId },
            recipient: { type: 'customer', id: customerId },
            transactionId: invoiceId,
        });

        const invoicePdfFile = render.transaction({
            entityId: invoiceId,
            printMode: render.PrintMode.PDF,
        });

        // Test mode redirects everything to one address so sandbox runs never reach customers.
        const recipients = testRecipientEmail ? [testRecipientEmail] : [customerId];
        const carbonCopy = testRecipientEmail ? [] : carbonCopyAddresses;

        email.send({
            author: authorId,
            recipients,
            cc: carbonCopy,
            subject: mergedEmail.subject,
            body: mergedEmail.body,
            attachments: [invoicePdfFile],
            relatedRecords: { entityId: customerId, transactionId: invoiceId },
        });

        return {
            status: SEND_STATUS.SENT,
            recipientSummary: testRecipientEmail || [primaryEmail, ...carbonCopyAddresses].join(', '),
        };
    };

    const stampInvoice = (invoiceId, values) => {
        record.submitFields({
            type: record.Type.INVOICE,
            id: invoiceId,
            values,
            options: { enableSourcing: false, ignoreMandatoryFields: true },
        });
    };

    /**
     * Full dunning decision and send for one invoice. Used by the Map/Reduce
     * (forceSend false) and by the manual button (forceSend true).
     *
     * Order of operations is deliberate: the invoice is stamped BEFORE the email
     * is sent. If the stamp fails (for example a locked accounting period) nothing
     * is sent and the failure is reported, so the same customer is never emailed
     * every day. If the send fails after a successful stamp, the stamp is rolled
     * back so the next run retries.
     */
    const sendDunning = ({ invoiceId, authorId, forceSend = false, testRecipientEmail = null }) => {
        const today = new Date();

        const invoiceFields = search.lookupFields({
            type: search.Type.INVOICE,
            id: invoiceId,
            columns: [
                'entity',
                'duedate',
                'amountremaining',
                INVOICE_FIELD.LEVEL,
                INVOICE_FIELD.LAST_LEVEL_DAYS,
                INVOICE_FIELD.LAST_SENT_DATE,
                INVOICE_FIELD.SEND_COUNT,
            ],
        });

        if (!(Number(invoiceFields.amountremaining) > 0) || !invoiceFields.duedate) {
            return { status: SEND_STATUS.SKIPPED, reason: 'Invoice is not open or has no due date.' };
        }

        const daysOverdue = countDaysBetween(parseDateText(invoiceFields.duedate), today);
        if (daysOverdue <= 0) {
            return { status: SEND_STATUS.SKIPPED, reason: 'Invoice is not overdue.' };
        }

        const dunningLevels = getDunningLevels();
        // A manual send before the first breakpoint falls back to the lowest level.
        const dunningLevel = pickDunningLevel(dunningLevels, daysOverdue) || (forceSend ? dunningLevels[0] : null);
        if (!dunningLevel) {
            return { status: SEND_STATUS.SKIPPED, reason: 'No dunning level has been reached yet.' };
        }

        const previousLevelId = invoiceFields[INVOICE_FIELD.LEVEL].length ? invoiceFields[INVOICE_FIELD.LEVEL][0].value : '';
        const previousLastLevelDays = Number(invoiceFields[INVOICE_FIELD.LAST_LEVEL_DAYS]) || 0;
        const previousLastSentDate = parseDateText(invoiceFields[INVOICE_FIELD.LAST_SENT_DATE]);
        const previousSendCount = Number(invoiceFields[INVOICE_FIELD.SEND_COUNT]) || 0;

        if (
            !forceSend &&
            !shouldSendDunning({
                dunningLevel,
                lastLevelDays: previousLastLevelDays,
                lastSentDate: previousLastSentDate,
                today,
            })
        ) {
            return { status: SEND_STATUS.SKIPPED, reason: 'Nothing due for this invoice today.' };
        }

        const customerId = invoiceFields.entity[0].value;

        // 1. Claim the invoice first.
        try {
            stampInvoice(invoiceId, {
                [INVOICE_FIELD.LEVEL]: dunningLevel.id,
                [INVOICE_FIELD.LAST_LEVEL_DAYS]: dunningLevel.days,
                [INVOICE_FIELD.LAST_SENT_DATE]: today,
                [INVOICE_FIELD.SEND_COUNT]: previousSendCount + 1,
            });
        } catch (error) {
            log.error(`Could not stamp invoice ${invoiceId}`, error);
            return {
                status: SEND_STATUS.ERROR,
                reason: `Invoice could not be updated (locked period?): ${error.message}`,
            };
        }

        // 2. Send. Roll the claim back if nothing went out.
        let sendResult;
        try {
            sendResult = sendInvoiceEmail({
                invoiceId,
                customerId,
                templateId: dunningLevel.templateId,
                authorId,
                testRecipientEmail,
            });
        } catch (error) {
            log.error(`Dunning email failed for invoice ${invoiceId}`, error);
            sendResult = { status: SEND_STATUS.ERROR, reason: error.message };
        }

        if (sendResult.status !== SEND_STATUS.SENT) {
            try {
                stampInvoice(invoiceId, {
                    [INVOICE_FIELD.LEVEL]: previousLevelId,
                    [INVOICE_FIELD.LAST_LEVEL_DAYS]: previousLastLevelDays || '',
                    [INVOICE_FIELD.LAST_SENT_DATE]: previousLastSentDate,
                    [INVOICE_FIELD.SEND_COUNT]: previousSendCount || '',
                });
            } catch (error) {
                log.error(`Rollback failed for invoice ${invoiceId}`, error);
            }
        }

        return { ...sendResult, levelName: dunningLevel.name, daysOverdue };
    };

    return {
        DUNNING_LEVEL_RECORD,
        INVOICE_FIELD,
        SEND_STATUS,
        getDunningLevels,
        pickDunningLevel,
        parseDateText,
        shouldSendDunning,
        getRecipients,
        sendInvoiceEmail,
        sendDunning,
    };
});
