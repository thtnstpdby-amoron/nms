// Interactive ONU reboot over the OLT's existing CLI session.
//
//   ZXAN#configure terminal
//   ZXAN(config)#pon-onu-mng gpon-onu_1/2/5:14
//   ZXAN(gpon-onu-mng 1/2/5:14)#reboot
//   Are you sure to reboot ONU?(y/n):        <- wording differs per firmware
//   yes                                       <- sent only after that question
//   ZXAN(gpon-onu-mng 1/2/5:14)#
//
// Rules this module enforces:
//   - every line is sent on its own and its reply is read before the next one,
//     each with its own timeout;
//   - "yes" is sent at most once, and only after detectRebootConfirmation()
//     recognised the OLT's question. An unrecognised question is never
//     answered: the SSH session is closed instead, which abandons it;
//   - a reboot is SUCCESS only when the OLT came back to its CLI prompt after
//     "yes" without any error text. A lost connection or timeout after "yes"
//     is UNKNOWN (the ONU may or may not be rebooting), never SUCCESS;
//   - after anything unexpected the session is closed, so a pending question
//     can never be "answered" by the next command another feature sends.

const STATES = Object.freeze({
    CONNECTING: 'CONNECTING',
    ENTERING_ONU_CONTEXT: 'ENTERING_ONU_CONTEXT',
    SENDING_REBOOT: 'SENDING_REBOOT',
    WAITING_CONFIRMATION: 'WAITING_CONFIRMATION',
    CONFIRMING_REBOOT: 'CONFIRMING_REBOOT',
    WAITING_RESULT: 'WAITING_RESULT',
    SUCCESS: 'SUCCESS',
    FAILED: 'FAILED',
    TIMEOUT: 'TIMEOUT',
    UNKNOWN: 'UNKNOWN'
});

// Final state -> status stored in olt_config_jobs.status (free text column).
const JOB_STATUS = { SUCCESS: 'success', FAILED: 'failed', TIMEOUT: 'failed', UNKNOWN: 'unknown' };

const DEFAULT_TIMEOUTS = Object.freeze({
    enterConfig: 15000,     // configure terminal
    enterContext: 15000,    // pon-onu-mng <if>
    confirmation: 15000,    // reboot -> question
    result: 30000,          // yes -> prompt
    restore: 10000          // each exit while leaving the context
});

// Text after a command that means it did not work, on top of the
// %Error / %Code classification zteCli.classify() already does.
const FAILURE_TEXT_RE = /(invalid|denied|not permitted|not allowed|unauthori[sz]ed|fail(?:ed|ure)?\b|error|does not exist|not exist|no such|unknown command|incomplete command|not online|offline|busy)/i;

const MAX_OUTPUT = 500;

class RebootStop extends Error {
    constructor(state, message, { abort = false, output = '' } = {}) {
        super(message);
        this.state = state;
        this.abort = abort;
        this.output = output;
    }
}

function lastLine(text) {
    const lines = String(text ?? '').split('\n');
    return lines[lines.length - 1];
}

// Removes the echoed command (first line) and the trailing CLI prompt.
function bodyOf(text, command, cli) {
    const lines = String(text ?? '').split('\n');
    if (lines.length && lines[0].trim().endsWith(String(command).trim())) lines.shift();
    while (lines.length && (cli.promptOf(lines[lines.length - 1]) || !lines[lines.length - 1].trim())) lines.pop();
    return lines.join('\n').replace(/^\n+|\s+$/g, '');
}

function clip(text, cli) {
    return cli.redactSecrets(String(text ?? '')).slice(0, MAX_OUTPUT);
}

// Closes the session and waits (max 2 s) until the old SSH connection has
// really closed, while this job still holds the session queue. Otherwise the
// old connection's late 'close' event could reach the session after the next
// queued job has already reconnected.
async function closeAndSettle(session, maxWaitMs = 2000) {
    const client = session.client;
    session.close();
    if (!client || typeof client.once !== 'function') return;
    await new Promise((resolve) => {
        const timer = setTimeout(resolve, maxWaitMs);
        timer.unref?.();
        client.once('close', () => { clearTimeout(timer); resolve(); });
    });
}

async function runOnuReboot({ session, cli, plan, restore, onProgress = null, timeouts = {} }) {
    const t = { ...DEFAULT_TIMEOUTS, ...timeouts };
    const cmds = plan.commands;
    cli.assertOnuIfName(cmds.ifName);

    const log = [];        // same shape as every other job: { command, ok, output }
    const stages = [];     // human-readable execution log for the dialog
    let state = null;
    let confirmationSent = false;
    let confirmationPrompt = null;
    let failedStep = null;

    const progress = () => {
        try { onProgress?.({ state, stages: stages.map(s => ({ ...s })) }); } catch { /* UI only */ }
    };
    const enter = (next) => { state = next; progress(); };
    const stage = (label, status = 'done', detail = null) => {
        stages.push({ label, status, ...(detail ? { detail } : {}) });
        progress();
    };

    const untilPrompt = (text) => {
        const prompt = cli.promptOf(lastLine(text));
        if (prompt) return { kind: 'prompt', prompt };
        if (cli.looksLikeQuestion(text)) return { kind: 'question' };
        return null;
    };

    // Sends one line, logs it, and turns transport errors into RebootStop.
    const step = async (send, command, timeoutMs, label) => {
        failedStep = log.length;
        let res;
        try {
            res = await send(command, untilPrompt, { timeoutMs, label });
        } catch (err) {
            const partial = err.partial ? bodyOf(err.partial, command, cli) : '';
            log.push({ command, ok: false, output: clip([err.message, partial].filter(Boolean).join('\n'), cli) });
            if (command === cmds.confirm && err.notSent) {
                confirmationSent = false;          // the connection was gone before "yes" was written
                const last = stages[stages.length - 1];
                if (last?.label === 'Confirmation sent') Object.assign(last, { status: 'failed', detail: 'not sent: connection lost' });
            }
            const after = confirmationSent;
            if (err.timeout) {
                throw new RebootStop(after ? STATES.UNKNOWN : STATES.TIMEOUT,
                    after
                        ? `No answer from the OLT within ${Math.round(timeoutMs / 1000)} s after the confirmation was sent. The reboot may or may not have started.`
                        : `No answer from the OLT within ${Math.round(timeoutMs / 1000)} s (${label}).`,
                    { abort: true, output: partial });
            }
            throw new RebootStop(after ? STATES.UNKNOWN : STATES.FAILED,
                after
                    ? `The SSH connection was lost after the confirmation was sent (${err.message}). The reboot may or may not have started.`
                    : `The SSH connection was lost (${err.message}). The reboot was not confirmed, so it was not executed.`,
                { abort: true, output: partial });
        }
        const body = bodyOf(res.text, command, cli);
        return { ...res, body };
    };

    const okLog = (command, body) => log.push({ command, ok: true, output: clip(body, cli) });
    const failLog = (command, body) => log.push({ command, ok: false, output: clip(body, cli) });

    const rejected = (body) => {
        const c = cli.classify(body);
        if (c.kind === 'error') return `${c.message || 'error'} (${c.code})`;
        const bad = FAILURE_TEXT_RE.exec(body);
        return bad ? cli.lastNonEmptyLine(body).trim() || bad[0] : null;
    };

    enter(STATES.CONNECTING);

    let outcome;
    try {
        outcome = await session.transaction(async ({ exec, send }) => {
            stage('Connecting to OLT');
            let abort = false;
            try {
                // ------------------------------------------ ONU context
                enter(STATES.ENTERING_ONU_CONTEXT);

                const conf = await step(send, cmds.enterConfig, t.enterConfig, 'configuration mode');
                if (conf.hit.kind !== 'prompt' || rejected(conf.body) || !/\(config[^)]*\)/i.test(conf.hit.prompt)) {
                    failLog(cmds.enterConfig, conf.body || `prompt: ${conf.hit.prompt ?? '(question)'}`);
                    throw new RebootStop(STATES.FAILED, `Could not enter configuration mode${rejected(conf.body) ? `: ${rejected(conf.body)}` : ''}.`,
                        { abort: conf.hit.kind !== 'prompt', output: conf.body });
                }
                okLog(cmds.enterConfig, conf.body);

                const ctx = await step(send, cmds.enterContext, t.enterContext, 'ONU management context');
                const ctxErr = rejected(ctx.body);
                if (ctx.hit.kind !== 'prompt' || ctxErr || !/onu-mng/i.test(ctx.hit.prompt)) {
                    failLog(cmds.enterContext, ctx.body || `prompt: ${ctx.hit.prompt ?? '(question)'}`);
                    throw new RebootStop(STATES.FAILED,
                        `Could not enter the ONU management context of ${cmds.ifName}${ctxErr ? `: ${ctxErr}` : ` (prompt is "${ctx.hit.prompt ?? 'a question'}")`}.`,
                        { abort: ctx.hit.kind !== 'prompt', output: ctx.body });
                }
                okLog(cmds.enterContext, ctx.body);
                stage('Entering ONU management context', 'done', ctx.hit.prompt);

                // ----------------------------------------------- reboot
                enter(STATES.SENDING_REBOOT);
                stage('Sending reboot command');
                enter(STATES.WAITING_CONFIRMATION);
                const rb = await step(send, cmds.reboot, t.confirmation, 'the reboot confirmation question');

                if (rb.hit.kind === 'prompt') {
                    const err = rejected(rb.body);
                    if (err) {
                        failLog(cmds.reboot, rb.body);
                        throw new RebootStop(STATES.FAILED, `The OLT rejected the reboot command: ${err}`, { output: rb.body });
                    }
                    okLog(cmds.reboot, rb.body);
                    throw new RebootStop(STATES.UNKNOWN,
                        'The OLT returned to its prompt without asking for confirmation, so nothing was confirmed. Whether the ONU is rebooting cannot be determined: check its status.',
                        { output: rb.body });
                }

                const question = cli.detectRebootConfirmation(rb.text);
                if (!question || !question.recognised) {
                    const line = question?.line ?? cli.lastNonEmptyLine(rb.text).trim();
                    failLog(cmds.reboot, rb.body || line);
                    throw new RebootStop(STATES.FAILED,
                        `The OLT asked a question that is not a recognisable reboot confirmation, so it was not answered: "${line}"${question?.reason ? ` (${question.reason})` : ''}.`,
                        { abort: true, output: rb.body || line });
                }
                confirmationPrompt = question.line;
                okLog(cmds.reboot, rb.body);
                stage('Reboot confirmation detected', 'done', question.line);

                // ---------------------------------------------- confirm
                enter(STATES.CONFIRMING_REBOOT);
                confirmationSent = true;               // written synchronously by the next call
                stage('Confirmation sent', 'done', question.answer);
                enter(STATES.WAITING_RESULT);
                const yes = await step(send, question.answer, t.result, 'the result of the reboot');

                if (yes.hit.kind === 'question') {
                    failLog(question.answer, yes.body);
                    throw new RebootStop(STATES.UNKNOWN,
                        `The OLT asked again after "${question.answer}" ("${cli.lastNonEmptyLine(yes.text).trim()}"). It was not answered a second time. Check the ONU status.`,
                        { abort: true, output: yes.body });
                }
                const yesErr = rejected(yes.body);
                if (yesErr) {
                    failLog(question.answer, yes.body);
                    throw new RebootStop(STATES.FAILED, `The OLT did not accept the reboot: ${yesErr}`, { output: yes.body });
                }
                okLog(question.answer, yes.body);
                stage('OLT accepted reboot command', 'done', yes.body || null);
                failedStep = null;

                return { state: STATES.SUCCESS, message: 'Perintah reboot berhasil diterima oleh OLT. ONU sedang melakukan proses reboot.' };
            } catch (err) {
                if (!(err instanceof RebootStop)) {
                    err = new RebootStop(confirmationSent ? STATES.UNKNOWN : STATES.FAILED, err.message, { abort: true });
                }
                abort = err.abort;
                return { state: err.state, message: err.message, output: err.output };
            } finally {
                if (abort) {
                    // Abandons a pending question / unknown CLI state. The next
                    // job of any feature reconnects with a fresh session.
                    await closeAndSettle(session);
                } else {
                    try {
                        if (!(await restore(exec, t.restore))) await closeAndSettle(session);
                    } catch {
                        await closeAndSettle(session);
                    }
                }
            }
        });
    } catch (err) {
        // Thrown before the transaction ran: SSH connect / login failed.
        log.push({ command: '(connect)', ok: false, output: clip(err.message, cli) });
        failedStep = 0;
        outcome = {
            state: err.timeout ? STATES.TIMEOUT : STATES.FAILED,
            message: `Could not open the SSH session to the OLT: ${err.message}`
        };
        stages.push({ label: 'Connecting to OLT', status: 'failed', detail: err.message });
    }

    if (outcome.state !== STATES.SUCCESS) {
        const last = stages[stages.length - 1];
        if (!last || last.status === 'done') {
            stages.push({ label: outcome.message, status: outcome.state === STATES.UNKNOWN ? 'unknown' : 'failed' });
        }
    }
    state = outcome.state;
    progress();

    return {
        state: outcome.state,
        status: JOB_STATUS[outcome.state],
        message: outcome.message,
        output: outcome.output ? clip(outcome.output, cli) : null,
        confirmationSent,
        confirmationPrompt,
        stages,
        log,
        failure: outcome.state === STATES.SUCCESS ? null : { step: failedStep ?? Math.max(0, log.length - 1), error: outcome.message }
    };
}

module.exports = { runOnuReboot, STATES, JOB_STATUS, DEFAULT_TIMEOUTS, FAILURE_TEXT_RE, bodyOf };
