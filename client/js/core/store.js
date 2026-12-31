function getCurrentUser() {
    try {
        return JSON.parse(sessionStorage.getItem('currentUser') || 'null');
    } catch {
        sessionStorage.removeItem('currentUser');
        return null;
    }
}

export const store = {
    routers: [],
    olts: [],
    areas: [],
    historyCache: {},
    ipList: [],
    pppoeList: {},
    pppProfiles: {},
    pppActive: {},
    arpList: {},

    routerDetails: {},
    oltDetails: {},

    notifications: [],
    alertVersion: 0,        // changes with every message about alerts
    unreadCount: 0,

    activityLogs: [],

    ws: null,
    listeners: [],
    pingHandlers: {},

    lastRequestedRouterId: null,

    _historyQueue: [],
    _historyInFlight: new Map(),    // request key -> timeout
    _HISTORY_TIMEOUT_MS: 15000,
    _HISTORY_CONCURRENCY: 4,

    currentUser: getCurrentUser(),

    init() {
        if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
            return;
        }
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = `${protocol}//${window.location.host}/ws`;

        this.ws = new WebSocket(wsUrl);

        this._historyInFlight.forEach(clearTimeout);
        this._historyInFlight.clear();

        this.ws.onopen = () => {
            this._reconnectAttempts = 0;

            this._outbox.splice(0).forEach(msg => this.ws.send(msg));
            this.getNotifications();
            this._pumpHistoryQueue();
        };

        this.ws.onmessage = (event) => {
            try {
                this.processPayload(JSON.parse(event.data));
            } catch (err) {
                console.error('payload parsing error: ', err);
            }
        };

        this.ws.onclose = () => {
            // Never delivered. Not kept for the next connection: a command must
            // not run long after the user gave up on it.
            if (this._outbox.length) console.warn(`${this._outbox.length} command(s) not sent: connection lost.`);
            this._outbox.length = 0;

            this._scheduleReconnect();
        };

        this.ws.onerror = () => {
            this.ws.close();
        };
    },

    _reconnectAttempts: 0,
    _reconnectTimer: null,

    // Messages sent while the socket is still opening; flushed in onopen.
    _outbox: [],

    _scheduleReconnect() {
        this._reconnectAttempts += 1;
        const delay = Math.min(1000 * 2 ** this._reconnectAttempts, 15000);
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = setTimeout(async () => {
            // The server also refuses the socket when the session has ended:
            // only then is it a matter for the login page.
            if (await this._sessionEnded()) {
                window.location.href = './login.html';
                return;
            }
            this.init();
        }, delay);
    },

    async _sessionEnded() {
        try {
            const res = await fetch('/api/session', { credentials: 'same-origin' });
            if (res.status === 401) return true;
            return res.ok && (await res.json()).authenticated === false;
        } catch {
            return false;       // server unreachable: keep trying
        }
    },

    send(action, payload = {}) {
        if (!this.ws) return;

        const msg = JSON.stringify({ action, ...payload });

        if (this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(msg);
        } else if (this.ws.readyState === WebSocket.CONNECTING) {
            this._outbox.push(msg);
        }
    },

    processPayload(payload) {
        if (this._routeIfPing(payload)) return;

        if (payload.type === 'router-list') {
            this.routers = payload.data;
            this.notify();
        } else if (payload.type === 'olt-list') {
            this.olts = payload.data;
            this.notify();
        } else if (payload.type === 'router-detail') {
            this.routerDetails[payload.id] = payload.data;
            this.notify();
        } else if (payload.type === 'olt-detail') {
            this.oltDetails[payload.id] = payload.data;
            this.notify();
        } else if (payload.type === 'olt-deleted') {
            window.dispatchEvent(new CustomEvent('olt-delete-result', { detail: { ok: true, id: payload.id } }));
        } else if (payload.type === 'error') {
            // Command refusals. Older server messages carry only `error`.
            if (payload.action === 'delete-olt') {
                window.dispatchEvent(new CustomEvent('olt-delete-result', {
                    detail: { ok: false, id: payload.id, code: payload.code, error: payload.error, dependents: payload.dependents, retryable: !!payload.retryable }
                }));
            }
            window.dispatchEvent(new CustomEvent('ws-command-error', { detail: payload }));
        } else if (payload.type === 'olt-credentials') {
            window.dispatchEvent(new CustomEvent('olt-credentials-received', {
                detail: { id: payload.id, data: payload.data }
            }));
        } else if (payload.type === 'olt-ssh') {
            window.dispatchEvent(new CustomEvent('olt-ssh-result', { detail: payload }));
        } else if (payload.type === 'interface-history') {

            const rId = payload.routerId ?? this.lastRequestedRouterId;
            this.historyCache[`${rId}-${payload.interface}`] = payload.data;
            this._historyDone(this._historyKey(rId, payload.interface, payload.window));
            this.notify();
        } else if (payload.type === 'ip-list') {
            this.ipList = payload.data;
            this.notify();
        } else if (payload.type === 'pppoe-list') {
            this.pppoeList[payload.routerId] = payload.data;
            this.notify();
        } else if (payload.type === 'ppp-profiles') {
            this.pppProfiles[payload.routerId] = payload.data;
            this.notify();
        } else if (payload.type === 'ppp-active') {
            this.pppActive[payload.routerId] = payload.data;
            this.notify();
        } else if (payload.type === 'arp-list') {
            this.arpList[payload.routerId] = payload.data;
            this.notify();
        } else if (payload.type === 'notification-list') {
            this.alertVersion++;
            this.notifications = payload.data || [];
            this._updateUnreadCount();
            this.notify();
        } else if (payload.type === 'notification-new') {
            this.alertVersion++;

            this.notifications.unshift(payload.data);
            if (this.notifications.length > 30) {
                this.notifications.length = 30;
            }
            this._updateUnreadCount();
            this.notify();

            window.dispatchEvent(new CustomEvent('trigger-toast-alert', {
                detail: payload.data
            }));
        } else if (payload.type === 'notification-job') {
            window.dispatchEvent(new CustomEvent('nms-job', { detail: payload.data }));
        } else if (payload.type === 'notification-resolved') {
            this.alertVersion++;

            const existing = this.notifications.find(n => n.id === payload.data.id);
            if (existing) {
                existing.resolved_at = payload.data.resolved_at;
                existing.downtime_ms = payload.data.downtime_ms;
            }
            this._updateUnreadCount();
            this.notify();
        } else if (payload.type === 'activity-log-new') {
            this.activityLogs.unshift(payload.data);

            if (this.activityLogs.length > 500) {
                this.activityLogs.pop();
            }

            this.notify();
        } else if (payload.type === 'router-credentials') {
            window.dispatchEvent(new CustomEvent('router-credentials-received', {
                detail: { id: payload.id, data: payload.data }
            }));
        }
    },

    // Ping output goes only to the windows opened for that target.
    _routeIfPing(payload) {
        if (payload?.type !== 'ping-data' && payload?.type !== 'ping-result') return false;

        const data = Array.isArray(payload.data) ? payload.data[0] : payload.data;
        if (data) (this.pingHandlers[payload.targetIp] || []).forEach(handler => handler(data));
        return true;
    },

    subscribe(callback) {
        if (!this.listeners.includes(callback)) {
            this.listeners.push(callback);
        }
    },

    unsubscribe(callback) {
        this.listeners = this.listeners.filter(listener => listener !== callback);
    },

    notify() {
        this.listeners.forEach(callback => callback(this));
    },

    requestHistory(routerId, interfaceName, windowString) {
        this.lastRequestedRouterId = routerId;
        const key = this._historyKey(routerId, interfaceName, windowString);
        if (this._historyInFlight.has(key) || this._historyQueue.some(q => q.key === key)) return;
        this._historyQueue.push({ key, routerId, interfaceName, windowString });
        this._pumpHistoryQueue();
    },

    _historyKey(routerId, interfaceName, windowString) {
        return JSON.stringify([routerId, interfaceName, windowString]);
    },

    _historyDone(key) {
        clearTimeout(this._historyInFlight.get(key));
        this._historyInFlight.delete(key);
        this._pumpHistoryQueue();
    },

    _pumpHistoryQueue() {
        if (this.ws?.readyState !== WebSocket.OPEN) return;     // onopen calls this again
        while (this._historyInFlight.size < this._HISTORY_CONCURRENCY && this._historyQueue.length > 0) {
            const { key, routerId, interfaceName, windowString } = this._historyQueue.shift();
            // An answer that never comes must not block the queue.
            this._historyInFlight.set(key, setTimeout(() => this._historyDone(key), this._HISTORY_TIMEOUT_MS));
            this.send('get-interface-history', { routerId, interface: interfaceName, window: windowString });
        }
    },

    _updateUnreadCount() {
        this.unreadCount = this.notifications.filter(n => !n.read && !n.resolved_at).length;
    },
    getNotifications() {
        this.send('get-notifications', {});
    },
    markNotificationRead(id) {

        const notif = this.notifications.find(n => n.id === id);
        if (notif?.read) return;
        this.alertVersion++;
        if (notif) {
            notif.read = true;
            this._updateUnreadCount();
            this.notify();
        }
        this.send('mark-notification-read', { id });        // also an older one, which is not in this list
    },
    // Any notification still showing the unread dot (resolved ones included).
    // The bell badge (unreadCount) only counts unread alerts that are still active.
    hasUnreadNotifications() {
        return (this.notifications || []).some(n => !n.read);
    },
    markAllPending: false,
    // Saved on the server first (POST, confirmed); the list changes only after
    // the database is updated. Resolves { updated, unreadActive }; rejects on
    // failure with nothing changed locally. A second call while one is running
    // returns the same promise.
    markAllNotificationsRead() {
        if (this._markAllPromise) return this._markAllPromise;
        this.markAllPending = true;
        this.notify();
        this._markAllPromise = (async () => {
            let res;
            try {
                res = await fetch('/api/device-notifications/mark-all-read', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' } });
            } catch {
                throw new Error('Network error: the server could not be reached.');
            }
            const body = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(body.error || `Request failed (${res.status}).`);
            this.notifications.forEach(n => { n.read = true; });
            this._updateUnreadCount();
            this.getNotifications();   // re-sync from the database over the existing WebSocket
            return body;
        })().finally(() => {
            this.markAllPending = false;
            this._markAllPromise = null;
            this.notify();
        });
        return this._markAllPromise;
    },

    async loadActivityLogs(filters = {}) {
        const params = new URLSearchParams(filters);

        const response = await fetch(`/api/activity-log?${params.toString()}`);

        if (!response.ok) {
            throw new Error('Failed to load activity log.');
        }

        const data = await response.json();

        this.activityLogs = data.logs;

        this.notify();

        return data;
    },

    async loadAreas() {
        const response = await fetch('/api/areas');

        if (!response.ok) {
            throw new Error('Failed to load areas.');
        }

        const data = await response.json();
        this.areas = data.areas;
        this.notify();
        return data.areas;
    },

    async loadDeviceNotifications(deviceType, deviceId) {
        const params = new URLSearchParams({ deviceType, deviceId });

        const response = await fetch(`/api/device-notifications?${params.toString()}`);

        if (!response.ok) {
            throw new Error('Failed to load device notifications.');
        }

        const data = await response.json();
        return data.notifications;
    },

    addRouter(data) { this.send('add-router', { data }); },
    editRouter(routerId, data) { this.send('edit-router', { id: routerId, data }); },
    getRouterCredentials(routerId) { this.send('get-router-credentials', { id: routerId }); },
    connectRouter(routerId) { this.send('connect-router', { id: routerId }); },
    disconnectRouter(routerId) { this.send('disconnect-router', { id: routerId }); },
    deleteRouter(routerId) { this.send('delete-router', { id: routerId }); },
    getRouterDetail(routerId) { this.send('get-router-detail', { id: routerId }); },

    addOlt(data) { this.send('add-olt', { data }); },
    editOlt(oltId, data) { this.send('edit-olt', { id: oltId, data }); },
    getOltCredentials(oltId) { this.send('get-olt-credentials', { id: oltId }); },
    connectOlt(oltId) { this.send('connect-olt', { id: oltId }); },
    disconnectOlt(oltId) { this.send('disconnect-olt', { id: oltId }); },
    deleteOlt(oltId) { this.send('delete-olt', { id: oltId }); },
    // Resolves with the server's answer: { ok: true } once the OLT is really
    // gone, or { ok: false, code, error, dependents? } when it was refused.
    deleteOltAndWait(oltId, timeoutMs = 20000) {
        return new Promise((resolve) => {
            const done = (result) => {
                clearTimeout(timer);
                window.removeEventListener('olt-delete-result', onResult);
                resolve(result);
            };
            const onResult = (e) => { if (String(e.detail.id) === String(oltId)) done(e.detail); };
            const timer = setTimeout(() => done({ ok: false, code: 'TIMEOUT', error: 'No answer from the server. Refresh the page to see whether the OLT was deleted.' }), timeoutMs);
            window.addEventListener('olt-delete-result', onResult);
            if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
                done({ ok: false, code: 'OFFLINE', error: 'Not connected to the server. Nothing was deleted. Try again in a moment.' });
                return;
            }
            this.deleteOlt(oltId);
        });
    },
    getOltDetail(oltId) { this.send('get-olt-detail', { id: oltId }); },

    kickPppoe(routerId, id) { this.send('kick-pppoe', { routerId, id }); },
    getPppoe(routerId) { this.send('get-pppoe', { routerId }); },
    getPppProfiles(routerId) { this.send('get-ppp-profiles', { routerId }); },
    getPppActive(routerId) { this.send('get-ppp-active', { routerId }); },

    addPppoe(routerId, data) { this.send('add-pppoe', { routerId, ...data }); },
    editPppoe(routerId, data) { this.send('edit-pppoe', { routerId, ...data }); },
    removePppoe(routerId, id) { this.send('remove-pppoe', { routerId, id }); },
    togglePppoeStatus(routerId, id, enable) {
        this.send(enable ? 'enable-pppoe' : 'disable-pppoe', { routerId, id });
    },

    getIpAddress(routerId) { this.send('get-ip', { routerId }); },
    addIpAddress(routerId, data) { this.send('add-ip', { routerId, ...data }); },
    editIpAddress(routerId, data) { this.send('edit-ip', { routerId, ...data }); },
    removeIpAddress(routerId, id) { this.send('remove-ip', { routerId, id }); },
    toggleIpAddressStatus(routerId, id, enable) {
        this.send(enable ? 'enable-ip' : 'disable-ip', { routerId, id });
    },

    editInterface(routerId, data) { this.send('edit-interface', { routerId, ...data }); },

    startPing(routerId, target) { this.send('start-ping', { routerId, target }); },
    stopPing(routerId, target) { this.send('stop-ping', { routerId, target }); },
    startDevicePing(deviceType, id) {
        this.send('start-device-ping', {
            deviceType,
            id
        });
    },

    stopDevicePing(deviceType, id) {
        this.send('stop-device-ping', {
            deviceType,
            id
        });
    },

    // Fetch the live profiles
    getOltProfiles(oltId) {
        this.send('olt-get-profiles', { oltId });
    },

    // Add a new profile
    // target: 'tcont' | 'traffic' | 'vlan' | 'vlan-profile' | 'onu-type'
    // data: { name: 'UP-1G', type: 4, bw: 1000000, ... }
    addOltProfile(oltId, target, data) {
        this.send('olt-add-profile', { oltId, target, data });
    },

    // Remove a profile
    // target: 'tcont' | 'traffic' | 'vlan' | 'vlan-profile' | 'onu-type'
    // nameOrId: 'UP-1G' or 118
    removeOltProfile(oltId, target, nameOrId) {
        this.send('olt-remove-profile', { oltId, target, nameOrId });
    }
};
