/**
 * @NApiVersion 2.1
 * @NModuleScope SameAccount
 *
 */
define(
    ['N/email', 'N/format', 'N/log', 'N/record', 'N/render', 'N/search', './CFA_LIB_ExpiredReminder_Ids'],
    (email, format, log, record, render, search, expiredReminderIds) => {
    const { ExpiredReminderLevelRecord, LevelField, InvoiceField } = expiredReminderIds;

    const MillisecondsPerDay = 86400000;
    const MaximumEmailCopyRecipients = 10; // email.send limit

    //in theory we can send to multiple customer contacts, but in practice not every single contact needs to be notified
    const ContactExpiredReminderField = 'custentity_cfa_expired_reminder_contact';

    const SendStatus = {
        SENT: 'SENT',
        SKIPPED: 'SKIPPED',
        ERROR: 'ERROR',
    };

    /**
     * Active expired_reminder levels sorted ascending by threshold days.
     */
    const getExpiredReminderLevels = () => {
        const expiredReminderLevels = [];

        search
            .create({
                type: ExpiredReminderLevelRecord,
                filters: [['isinactive', 'is', 'F']],
                columns: [
                    search.createColumn({ name: LevelField.DAYS, sort: search.Sort.ASC }),
                    LevelField.TEMPLATE_ID,
                    LevelField.REPEAT_DAYS,
                    'name',
                ],
            })
            .run()
            .each((searchResult) => {
                expiredReminderLevels.push({
                    id: searchResult.id,
                    name: searchResult.getValue('name'),
                    days: Number(searchResult.getValue(LevelField.DAYS)),
                    templateId: Number(searchResult.getValue(LevelField.TEMPLATE_ID)),
                    repeatDays: Number(searchResult.getValue(LevelField.REPEAT_DAYS)) || 0,
                });
                return true;
            });

        return expiredReminderLevels;
    };

    //Highest level whose threshold has been reached

    const pickExpiredReminderLevel = (expiredReminderLevels, daysOverdue) => {
        const reachedLevels = expiredReminderLevels.filter((expiredReminderLevel) => expiredReminderLevel.days <= daysOverdue);
        return reachedLevels.length ? reachedLevels[reachedLevels.length - 1] : null;
    };

    const parseDateText = (dateText) => (dateText ? format.parse({ value: dateText, type: format.Type.DATE }) : null);

    // Whole calendar days
    const toDayNumber = (date) => Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / MillisecondsPerDay);

    const countDaysBetween = (earlierDate, laterDate) => toDayNumber(laterDate) - toDayNumber(earlierDate);

    /**
     * Decides whether the picked level needs a notice today.
     *  - never dunned                          -> send
     *  - picked level is above the last sent   -> send (a new level was reached)
     *  - same level and it repeats             -> send once the repeat window elapsed
     * Comparing thresholds instead of record IDs keeps this correct when levels
     * are added, inactivated or retired.
     */
    const shouldSendExpiredReminder = ({ expiredReminderLevel, lastLevelDays, lastSentDate, today }) => {
        if (!lastLevelDays) {
            return true;
        }
        if (expiredReminderLevel.days > lastLevelDays) {
            return true;
        }
        if (expiredReminderLevel.days === lastLevelDays && expiredReminderLevel.repeatDays > 0 && lastSentDate) {
            return countDaysBetween(lastSentDate, today) >= expiredReminderLevel.repeatDays;
        }
        return false;
    };

    /**
     * Primary email is the TO (the customer's internal ID is passed to email.send).
     * Every active contact flagged as a expired_reminder contact is a CC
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
                    [ContactExpiredReminderField, 'is', 'T'],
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
    const sendInvoiceEmail = ({ invoiceId, customerId, templateId, authorId }) => {
        const { primaryEmail, carbonCopyAddresses } = getRecipients(customerId);

        if (!primaryEmail) {
            return { status: SendStatus.SKIPPED, reason: 'Customer has no primary email address.' };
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

        email.send({
            author: authorId,
            recipients: [customerId],
            cc: carbonCopyAddresses,
            subject: mergedEmail.subject,
            body: mergedEmail.body,
            attachments: [invoicePdfFile],
            relatedRecords: { entityId: customerId, transactionId: invoiceId },
        });

        return {
            status: SendStatus.SENT,
            recipientSummary: [primaryEmail, ...carbonCopyAddresses].join(', '),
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
     * Full expired_reminder decision and send for one invoice. Used by the Map/Reduce
     * (forceSend false) and by the manual button (forceSend true).
     */
    const sendExpiredReminder = ({ invoiceId, authorId, forceSend = false }) => {
        const today = new Date();

        const invoiceFields = search.lookupFields({
            type: search.Type.INVOICE,
            id: invoiceId,
            columns: [
                'entity',
                'duedate',
                'amountremaining',
                InvoiceField.LEVEL,
                InvoiceField.LAST_LEVEL_DAYS,
                InvoiceField.LAST_SENT_DATE,
                InvoiceField.SEND_COUNT,
            ],
        });

        if (!(Number(invoiceFields.amountremaining) > 0) || !invoiceFields.duedate) {
            return { status: SendStatus.SKIPPED, reason: 'Invoice is not open or has no due date.' };
        }

        const daysOverdue = countDaysBetween(parseDateText(invoiceFields.duedate), today);
        if (daysOverdue <= 0) {
            return { status: SendStatus.SKIPPED, reason: 'Invoice is not overdue.' };
        }

        const expiredReminderLevels = getExpiredReminderLevels();
        // A manual send before the first breakpoint falls back to the lowest level.
        const expiredReminderLevel = pickExpiredReminderLevel(expiredReminderLevels, daysOverdue) || (forceSend ? expiredReminderLevels[0] : null);
        if (!expiredReminderLevel) {
            return { status: SendStatus.SKIPPED, reason: 'No expired_reminder level has been reached yet.' };
        }

        const previousLevelId = invoiceFields[InvoiceField.LEVEL].length ? invoiceFields[InvoiceField.LEVEL][0].value : '';
        const previousLastLevelDays = Number(invoiceFields[InvoiceField.LAST_LEVEL_DAYS]) || 0;
        const previousLastSentDate = parseDateText(invoiceFields[InvoiceField.LAST_SENT_DATE]);
        const previousSendCount = Number(invoiceFields[InvoiceField.SEND_COUNT]) || 0;

        if (
            !forceSend &&
            !shouldSendExpiredReminder({
                expiredReminderLevel,
                lastLevelDays: previousLastLevelDays,
                lastSentDate: previousLastSentDate,
                today,
            })
        ) {
            return { status: SendStatus.SKIPPED, reason: 'Nothing due for this invoice today.' };
        }

        const customerId = invoiceFields.entity[0].value;

        // Update the invoice first.
        try {
            stampInvoice(invoiceId, {
                [InvoiceField.LEVEL]: expiredReminderLevel.id,
                [InvoiceField.LAST_LEVEL_DAYS]: expiredReminderLevel.days,
                [InvoiceField.LAST_SENT_DATE]: today,
                [InvoiceField.SEND_COUNT]: previousSendCount + 1,
            });
        } catch (error) {
            log.error(`Could not stamp invoice ${invoiceId}`, error);
            return {
                status: SendStatus.ERROR,
                reason: `Invoice could not be updated (locked period?): ${error.message}`,
            };
        }

        let sendResult;
        try {
            sendResult = sendInvoiceEmail({
                invoiceId,
                customerId,
                templateId: expiredReminderLevel.templateId,
                authorId,
            });
        } catch (error) {
            log.error(`ExpiredReminder email failed for invoice ${invoiceId}`, error);
            sendResult = { status: SendStatus.ERROR, reason: error.message };
        }

        if (sendResult.status !== SendStatus.SENT) {
            try {
                stampInvoice(invoiceId, {
                    [InvoiceField.LEVEL]: previousLevelId,
                    [InvoiceField.LAST_LEVEL_DAYS]: previousLastLevelDays || '',
                    [InvoiceField.LAST_SENT_DATE]: previousLastSentDate,
                    [InvoiceField.SEND_COUNT]: previousSendCount || '',
                });
            } catch (error) {
                log.error(`Rollback failed for invoice ${invoiceId}`, error);
            }
        }

        return { ...sendResult, levelName: expiredReminderLevel.name, daysOverdue };
    };

    return {
        SendStatus,
        getExpiredReminderLevels,
        pickExpiredReminderLevel,
        parseDateText,
        shouldSendExpiredReminder,
        getRecipients,
        sendInvoiceEmail,
        sendExpiredReminder,
    };
});
