/**
 * @NApiVersion 2.1
 * @NScriptType ClientScript
 * @NModuleScope SameAccount
 */
define(['./CFA_LIB_ExpiredReminder_Ids'], (expiredReminderIds) => {
    const { InvoiceField } = expiredReminderIds;

    const BANNER_ELEMENT_ID = 'cfa_expired_reminder_banner';

    const pageInit = (scriptContext) => {
        const invoiceRecord = scriptContext.currentRecord;

        if (!invoiceRecord.getValue(InvoiceField.LEVEL)) {
            return;
        }

        if (!(Number(invoiceRecord.getValue('amountremaining')) > 0)) {
            return;
        }

        const levelName = invoiceRecord.getText(InvoiceField.LEVEL);
        const lastSentDate = invoiceRecord.getText(InvoiceField.LAST_SENT_DATE);
        const sendCount = invoiceRecord.getValue(InvoiceField.SEND_COUNT);

        const banner = document.createElement('div');
        banner.id = BANNER_ELEMENT_ID;
        banner.setAttribute('role', 'status');
        banner.style.cssText = [
            'margin: 8px 0',
            'padding: 10px 14px',
            'border: 1px solid #e6c200',
            'border-left: 4px solid #f0c000',
            'background: #fff8dc',
            'color: #5c4b00',
            'font-size: 13px',
            'line-height: 1.4',
        ].join(';');

        const title = document.createElement('div');
        title.style.fontWeight = 'bold';
        title.textContent = 'Due Date has passed and Expired Reminder is in progress';

        const detail = document.createElement('div');
        detail.textContent = `Last notice: ${levelName}, sent ${lastSentDate}. ${sendCount} notice(s) sent in total.`;

        banner.appendChild(title);
        banner.appendChild(detail);

        // The form sits inside the NetSuite page body; fall back to the body if the layout changes.
        const anchor = document.getElementById('div__body') || document.body;
        anchor.insertBefore(banner, anchor.firstChild);
    };

    return { pageInit };
});
