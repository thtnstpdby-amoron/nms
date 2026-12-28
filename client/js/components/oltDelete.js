// Delete an OLT and report what really happened. The server refuses while
// FTTH assets (OTB, ODC, customers) still belong to the OLT, or when its
// topology could not be cleaned up; in both cases nothing is deleted.
import { store } from '../core/store.js';
import { toast } from '../utils/ui.js';
import { showConflictNotice } from './conflictNotice.js';

export async function runOltDelete(olt) {
    const result = await store.deleteOltAndWait(olt.id);
    if (result.ok) {
        toast({ title: 'OLT deleted', message: olt.name, tone: 'success' });
        return true;
    }
    await showConflictNotice(
        { error: result.error, code: result.code || 'OLT_DELETE_FAILED', dependents: result.dependents, retryable: result.retryable },
        { onRetry: () => runOltDelete(olt) }
    );
    return false;
}
