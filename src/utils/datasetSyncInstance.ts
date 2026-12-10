import { getAuthHeaders } from '../firebase';
import { createDatasetSyncClient } from './datasetSync';

/** App-wide dataset sync client (one per tab). */
export const datasetSync = createDatasetSyncClient({ getHeaders: getAuthHeaders });
