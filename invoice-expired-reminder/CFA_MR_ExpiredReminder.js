/**
 * @NApiVersion 2.1
 * @NScriptType MapReduceScript
 * @NModuleScope SameAccount
 */
define(
    ['N/email', 'N/log', 'N/runtime', 'N/search', './CFA_LIB_ExpiredReminder', './CFA_LIB_ExpiredReminder_Ids'],
    (email, log, runtime, search, expiredReminderLibrary, expiredReminderIds) => {
    const CandidateSearchId = 'customsearch_cfa_expired_reminder_candidates';
    const DaysOverdueFormula = '{today} - {duedate}';

    const Parameter = {
        AUTHOR_ID: 'custscript_cfa_expired_reminder_author',
        NOTIFY_ID: 'custscript_cfa_expired_reminder_notify',
    };

    const { InvoiceField } = expiredReminderIds;
    const { SendStatus } = expiredReminderLibrary;

    const getInputData = () => {
        const expiredReminderLevels = expiredReminderLibrary.getExpiredReminderLevels();
        if (!expiredReminderLevels.length) {
            log.audit('ExpiredReminder', 'No active expired_reminder levels. Nothing to do.');
            return [];
        }

        const lowestThresholdDays = expiredReminderLevels[0].days;
        const candidateSearch = search.load({ id: CandidateSearchId });

        // Columns are set here so map can rely on their names.
        candidateSearch.columns = [
            search.createColumn({ name: 'entity' }),
            search.createColumn({ name: 'duedate' }),
            search.createColumn({ name: 'formulanumeric', formula: DaysOverdueFormula }),
            search.createColumn({ name: InvoiceField.LAST_LEVEL_DAYS }),
            search.createColumn({ name: InvoiceField.LAST_SENT_DATE }),
        ];

        candidateSearch.filters.push(
            search.createFilter({
                name: 'formulanumeric',
                formula: DaysOverdueFormula,
                operator: search.Operator.GREATERTHANOREQUALTO,
                values: lowestThresholdDays,
            })
        );

        return candidateSearch;
    };

    const map = (mapContext) => {
        const searchResult = JSON.parse(mapContext.value);
        const daysOverdue = Number(searchResult.values.formulanumeric);

        const expiredReminderLevel = expiredReminderLibrary.pickExpiredReminderLevel(expiredReminderLibrary.getExpiredReminderLevels(), daysOverdue);
        if (!expiredReminderLevel) {
            return;
        }

        const isDue = expiredReminderLibrary.shouldSendExpiredReminder({
            expiredReminderLevel,
            lastLevelDays: Number(searchResult.values[InvoiceField.LAST_LEVEL_DAYS]) || 0,
            lastSentDate: expiredReminderLibrary.parseDateText(searchResult.values[InvoiceField.LAST_SENT_DATE]),
            today: new Date(),
        });

        if (isDue) {
            mapContext.write({ key: searchResult.id, value: { invoiceId: searchResult.id } });
        }
    };

    const reduce = (reduceContext) => {
        const { invoiceId } = JSON.parse(reduceContext.values[0]);
        const currentScript = runtime.getCurrentScript();

        const sendResult = expiredReminderLibrary.sendExpiredReminder({
            invoiceId,
            authorId: currentScript.getParameter({ name: Parameter.AUTHOR_ID }),
            forceSend: false,
        });

        reduceContext.write({
            key: sendResult.status,
            value: { invoiceId, reason: sendResult.reason || '' },
        });
    };

    const summarize = (summaryContext) => {
        const resultCounts = {};
        const problemLines = [];

        summaryContext.output.iterator().each((status, valueText) => {
            resultCounts[status] = (resultCounts[status] || 0) + 1;
            if (status === SendStatus.ERROR) {
                const { invoiceId, reason } = JSON.parse(valueText);
                problemLines.push(`Invoice ${invoiceId}: ${reason}`);
            }
            return true;
        });

        if (summaryContext.inputSummary.error) {
            problemLines.push(`Input stage: ${summaryContext.inputSummary.error}`);
        }
        ['mapSummary', 'reduceSummary'].forEach((stageName) => {
            summaryContext[stageName].errors.iterator().each((key, errorText) => {
                problemLines.push(`${stageName} key ${key}: ${JSON.parse(errorText).message}`);
                return true;
            });
        });

        log.audit('ExpiredReminder run summary', JSON.stringify(resultCounts));

        const notifyEmployeeId = runtime.getCurrentScript().getParameter({ name: Parameter.NOTIFY_ID });
        if (notifyEmployeeId) {
            email.send({
                author: notifyEmployeeId,
                recipients: [notifyEmployeeId],
                subject: 'Daily expired_reminder run complete',
                body: `Results: ${JSON.stringify(resultCounts)}${problemLines.length ? `\n\nProblems:\n${problemLines.join('\n')}` : ''}`,
            });
        }
    };

    return { getInputData, map, reduce, summarize };
});
