import apiClient from './apiClient';
import { API_ENDPOINTS, ROUTES } from './constants';

export async function resolveTrackedApplication(code, options) {
  const { data } = await apiClient.post(API_ENDPOINTS.APPLICATIONS_TRACK_RESOLVE, { code }, options);
  return `${ROUTES.APPLICANT_STATUS}?id=${encodeURIComponent(data.application_no)}`;
}
