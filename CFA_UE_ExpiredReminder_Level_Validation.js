/**
 * @NApiVersion 2.1
 * @NScriptType UserEventScript
 * @NModuleScope SameAccount
 * Deployment: Applied To ExpiredReminder Level (customrecord_cfa_expired_reminder_level)
 */
define(['N/error', 'N/search', './CFA_LIB_ExpiredReminder_Ids'], (error, search, expiredReminderIds) => {
    const { ExpiredReminderLevelRecord, LevelField } = expiredReminderIds;

    const rejectSave = (name, messageText) => {
        throw error.create({ name, message: messageText, notifyOff: true });
    };

    const beforeSubmit = (scriptContext) => {
        const eventTypes = scriptContext.UserEventType;
        if (scriptContext.type !== eventTypes.CREATE && scriptContext.type !== eventTypes.EDIT) {
            return;
        }

        const expiredReminderLevelRecord = scriptContext.newRecord;
        if (expiredReminderLevelRecord.getValue('isinactive')) {
            return;
        }

        const thresholdDays = Number(expiredReminderLevelRecord.getValue(LevelField.DAYS));
        const repeatDays = Number(expiredReminderLevelRecord.getValue(LevelField.REPEAT_DAYS)) || 0;

        if (!Number.isInteger(thresholdDays) || thresholdDays <= 0) {
            rejectSave('INVALID_EXPIRED_REMINDER_DAYS', 'Days overdue must be a whole number greater than 0.');
        }
        if (!expiredReminderLevelRecord.getValue(LevelField.TEMPLATE_ID)) {
            rejectSave('MISSING_EXPIRED_REMINDER_TEMPLATE', 'An email template ID is required.');
        }
        if (repeatDays < 0) {
            rejectSave('INVALID_EXPIRED_REMINDER_REPEAT', 'Repeat interval cannot be negative.');
        }

        const duplicateFilters = [
            ['isinactive', 'is', 'F'],
            'AND',
            [LevelField.DAYS, 'equalto', thresholdDays],
        ];
        if (expiredReminderLevelRecord.id) {
            duplicateFilters.push('AND', ['internalid', 'noneof', expiredReminderLevelRecord.id]);
        }

        const duplicateCount = search
            .create({ type: ExpiredReminderLevelRecord, filters: duplicateFilters })
            .runPaged().count;

        if (duplicateCount > 0) {
            rejectSave('DUPLICATE_EXPIRED_REMINDER_LEVEL', `An active expired_reminder level for ${thresholdDays} days already exists.`);
        }
    };

    return { beforeSubmit };
});
