/**
 * useApplicationStatus.js — Custom Hook
 * Handles real-time status tracking for a specific application.
 * Phase 5: Automatically tracks payment verification transitions.
 */

import { useState, useEffect, useRef } from 'react';
import apiClient from '../utils/apiClient';
import { API_ENDPOINTS, STATUSES } from '../utils/constants';

const POLLING_INTERVAL_MS = 5000; // 5 seconds

export const useApplicationStatus = (appId) => {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState(null);
  const lastSuccess = useRef(null);

  useEffect(() => {
    if (!appId) return;
    const controller = new AbortController();
    let timer;
    if (lastSuccess.current?.appId !== appId) lastSuccess.current = null;

    async function fetchStatus() {
      let error = null;
      try {
        const response = await apiClient.get(API_ENDPOINTS.APPLICATIONS_STATUS(appId), { signal: controller.signal });
        if (!controller.signal.aborted && response?.success) lastSuccess.current = { appId, data: response.data };
      } catch (err) {
        if (controller.signal.aborted) return;
        console.error('[useApplicationStatus] Fetch failed:', err);
        error = err.message || 'Failed to fetch status';
      }
      if (controller.signal.aborted) return;
      const latestData = lastSuccess.current?.data ?? null;
      setResult({ appId, revision, data: latestData, error });
      if (
        latestData?.status === STATUSES.PAYMENT_PROCESSING ||
        latestData?.status === STATUSES.PAYMENT_VERIFICATION_PENDING ||
        latestData?.cancellation?.amount_received != null
      ) {
        timer = setTimeout(fetchStatus, POLLING_INTERVAL_MS);
      }
    }
    fetchStatus();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [appId, revision]);

  const current = result?.appId === appId ? result : null;
  return {
    data: current?.data ?? null,
    status: current?.data?.status ?? null,
    isLoading: Boolean(appId) && current?.revision !== revision,
    error: current?.error ?? null,
    refresh: () => setRevision(value => value + 1),
  };
};

export default useApplicationStatus;
