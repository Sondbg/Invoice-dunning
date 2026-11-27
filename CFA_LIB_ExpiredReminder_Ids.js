/**
 * @NApiVersion 2.1
 * @NModuleScope SameAccount
 *
 */
define([], () => {
    const ExpiredReminderLevelRecord = 'customrecord_cfa_expired_reminder_level';

    const LevelField = {
        DAYS: 'custrecord_cfa_expired_reminder_days',
        TEMPLATE_ID: 'custrecord_cfa_expired_reminder_template_id',
        REPEAT_DAYS: 'custrecord_cfa_expired_reminder_repeat_days',
    };

    const InvoiceField = {
        //last reminder level sent
        LEVEL: 'custbody_cfa_expired_reminder_level',
        //threshold in days of that level
        LAST_LEVEL_DAYS: 'custbody_cfa_expired_reminder_last_days',
        //date of the last notice
        LAST_SENT_DATE: 'custbody_cfa_expired_reminder_last_sent',
        //total notices sent
        SEND_COUNT: 'custbody_cfa_expired_reminder_count',
    };

    return {
        ExpiredReminderLevelRecord,
        LevelField,
        InvoiceField,
    };
});
