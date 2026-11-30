/**
 * @NApiVersion 2.1
 * @NScriptType UserEventScript
 * @NModuleScope SameAccount
 *
 * Invoice user event: one script, two entry points.
 *
 * afterSubmit (CREATE only)  emails the customer when an invoice is created.

 * beforeLoad (VIEW, EDIT)    shows a banner once expired_reminder has been initiated,
 *                            reading the fields stamped on the invoice, and attaches
 *                            the client script that draws the same banner in the DOM
 *                            while the invoice is being edited.
 *
 */
define(
    ['N/email', 'N/log', 'N/runtime', 'N/ui/message', './CFA_LIB_ExpiredReminder', './CFA_LIB_ExpiredReminder_Ids'],
    (email, log, runtime, message, expiredReminderLibrary, expiredReminderIds) => {
    const { InvoiceField } = expiredReminderIds;

    const Parameter = {
        TEMPLATE_ID: 'custscript_cfa_invoice_email_template',
        AUTHOR_ID: 'custscript_cfa_invoice_email_author',
        NOTIFY_ID: 'custscript_cfa_invoice_email_notify',
    };

    const SuppressField = 'custbody_cfa_suppress_auto_email';

    const notifyFailure = (notifyEmployeeId, invoiceId, reasonText) => {
        if (!notifyEmployeeId) {
            return;
        }
        try {
            email.send({
                author: notifyEmployeeId,
                recipients: [notifyEmployeeId],
                subject: `Invoice email failed for invoice ${invoiceId}`,
                body: `The invoice created email was not sent. Reason: ${reasonText}`,
            });
        } catch (error) {
            log.error('Could not send failure notification', error);
        }
    };

    const clearExpiredReminderFields = (invoiceRecord) => {
        Object.values(InvoiceField).forEach((fieldId) => {
            invoiceRecord.setValue({ fieldId, value: '' });
        });
    };

    const beforeLoad = (scriptContext) => {
        if (runtime.executionContext !== runtime.ContextType.USER_INTERFACE) {
            return;
        }

        const { type, form, newRecord: invoiceRecord } = scriptContext;
        const eventTypes = scriptContext.UserEventType;

        // Gives the client script its pageInit so it can draw the DOM banner in edit mode.
        form.clientScriptModulePath = './CFA_CS_Invoice_ExpiredReminder_Banner.js';

        if (type === eventTypes.COPY) {
            clearExpiredReminderFields(invoiceRecord);
            return;
        }

        if (type !== eventTypes.VIEW && type !== eventTypes.EDIT) {
            return;
        }

        if (!invoiceRecord.getValue(InvoiceField.LEVEL)) {
            return;
        }

        // A paid invoice has nothing outstanding, so the reminder banner no longer applies.
        if (!(Number(invoiceRecord.getValue('amountremaining')) > 0)) {
            return;
        }

        form.addPageInitMessage({
            type: message.Type.WARNING,
            title: 'Due Date has passed and Expired Reminder is in progress',
            message:
                `Last notice: ${invoiceRecord.getText(InvoiceField.LEVEL)}, sent ${invoiceRecord.getText(InvoiceField.LAST_SENT_DATE)}. ` +
                `${invoiceRecord.getValue(InvoiceField.SEND_COUNT)} notice(s) sent in total.`,
        });
    };

    const afterSubmit = (scriptContext) => {
        if (scriptContext.type !== scriptContext.UserEventType.CREATE) {
            return;
        }

        const invoiceRecord = scriptContext.newRecord;
        const invoiceId = invoiceRecord.id;
        const currentScript = runtime.getCurrentScript();
        const notifyEmployeeId = currentScript.getParameter({ name: Parameter.NOTIFY_ID });

        try {
            if (invoiceRecord.getValue(SuppressField)) {
                return;
            }
            if (!(Number(invoiceRecord.getValue('total')) > 0)) {
                return;
            }

            const sendResult = expiredReminderLibrary.sendInvoiceEmail({
                invoiceId,
                customerId: invoiceRecord.getValue('entity'),
                templateId: currentScript.getParameter({ name: Parameter.TEMPLATE_ID }),
                authorId: currentScript.getParameter({ name: Parameter.AUTHOR_ID }),
            });

            if (sendResult.status !== expiredReminderLibrary.SendStatus.SENT) {
                log.audit(`Invoice ${invoiceId} email not sent`, sendResult.reason);
                notifyFailure(notifyEmployeeId, invoiceId, sendResult.reason);
            }
        } catch (error) {
            log.error(`Invoice created email failed for invoice ${invoiceId}`, error);
            notifyFailure(notifyEmployeeId, invoiceId, error.message);
        }
    };

    return { beforeLoad, afterSubmit };
});
