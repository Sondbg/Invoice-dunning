/**
 * @NApiVersion 2.1
 * @NScriptType WorkflowActionScript
 * @NModuleScope SameAccount
 *
 * Requirement 4 (bonus): manual "Send ExpiredReminder Email" button.
 *
 * The button itself is a SuiteFlow button on the invoice (workflow on Invoice)
 */
define(['N/error', 'N/runtime', './CFA_LIB_ExpiredReminder'], (error, runtime, expiredReminderLibrary) => {
    const onAction = (scriptContext) => {
        const invoiceId = scriptContext.newRecord.id;
        const currentUser = runtime.getCurrentUser();

        const sendResult = expiredReminderLibrary.sendExpiredReminder({
            invoiceId,
            authorId: currentUser.id,
            forceSend: true,
        });

        if (sendResult.status !== expiredReminderLibrary.SendStatus.SENT) {
            throw error.create({
                name: 'EXPIRED_REMINDER_EMAIL_NOT_SENT',
                message: `ExpiredReminder email was not sent. ${sendResult.reason}`,
                notifyOff: true,
            });
        }

        return `${sendResult.levelName} email sent to ${sendResult.recipientSummary}`;
    };

    return { onAction };
});
