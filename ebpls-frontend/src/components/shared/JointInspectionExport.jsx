import { useState } from 'react';
import { Download } from 'lucide-react';
import toast from 'react-hot-toast';
import apiClient from '../../utils/apiClient';
import Button from '../ui/Button';

export default function JointInspectionExport({ endpoint }) {
  const [busy, setBusy] = useState(false);
  async function download() {
    setBusy(true);
    try {
      const pdf = await apiClient.get(endpoint, { responseType: 'blob' });
      const url = URL.createObjectURL(pdf);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'Joint_Inspection_List_Liliw.pdf';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      toast.error(error.message || 'Unable to export the Joint Inspection List.');
    } finally {
      setBusy(false);
    }
  }
  return <Button type="button" variant="secondary" size="sm" onClick={download} isLoading={busy} leftIcon={<Download size={16} />}>
    Export JIL
  </Button>;
}
