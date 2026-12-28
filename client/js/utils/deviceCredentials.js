// Asks the server for a device's edit-form data (secrets are never included:
// only hasPassword / hasCommunity / ... flags). Resolves with the data, or
// null when there is no answer in time or a request is already running.
const TIMEOUT_MS = 10000;
const running = new Set();

export function fetchDeviceForm(eventName, id, send) {
    const key = `${eventName}:${id}`;
    if (running.has(key)) return Promise.resolve(null);
    running.add(key);

    return new Promise((resolve, reject) => {
        const finish = (settle, value) => {
            clearTimeout(timer);
            window.removeEventListener(eventName, onReceived);
            running.delete(key);
            settle(value);
        };
        const onReceived = (e) => { if (e.detail.id === id) finish(resolve, e.detail.data); };
        const timer = setTimeout(() => finish(reject, new Error('No answer from the server. Try again in a moment.')), TIMEOUT_MS);

        window.addEventListener(eventName, onReceived);
        send();
    });
}
