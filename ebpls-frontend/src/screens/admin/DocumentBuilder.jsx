import { useEffect, useState, useRef } from 'react';
import { FileText, Upload, CheckCircle2, AlertCircle } from 'lucide-react';
import Button from '../../components/ui/Button';
import { apiClient } from '../../utils/apiClient';
import toast from 'react-hot-toast';

const templateEndpoint = '/api/admin/document-templates';

const TEMPLATES = [
  { 
    id: 'business-permit', 
    name: 'Business Permit', 
    description: 'Official permit issued upon payment completion.',
  },
  { 
    id: 'e-resibo', 
    name: 'E-Resibo (Official Receipt)', 
    description: 'Official receipt for a confirmed payment.',
  },
  { 
    id: 'top', 
    name: 'Tax Order of Payment (TOP)', 
    description: 'Pre-payment fee breakdown document issued by Treasury.',
  },
  { 
    id: 'barangay-clearance', 
    name: 'Barangay Clearance', 
    description: 'PDF for existing barangay-issued clearances.',
  },
];

const DocumentBuilder = () => {
  const [activeTemplateId, setActiveTemplateId] = useState(TEMPLATES[0].id);
  const [uploadingId, setUploadingId] = useState(null);
  const [templateFields, setTemplateFields] = useState(null);
  const [fieldsError, setFieldsError] = useState('');
  const fileInputRef = useRef(null);

  const activeTemplate = TEMPLATES.find(t => t.id === activeTemplateId);
  const fields = templateFields?.[activeTemplateId];

  useEffect(() => {
    const request = new AbortController();
    apiClient.get(templateEndpoint, { signal: request.signal })
      .then(response => { if (!request.signal.aborted) setTemplateFields(response.data); })
      .catch(error => { if (!request.signal.aborted) setFieldsError(error.message); });
    return () => request.abort();
  }, []);

  const handleFileUpload = async (event, templateId) => {
    const file = event.target.files?.[0];
    if (!file) return;
    event.target.value = '';
    if (file.type !== 'application/pdf') { toast.error('Please upload a valid PDF file.'); return; }
    if (file.size > 5 * 1024 * 1024) { toast.error('File size must be less than 5MB.'); return; }

    setUploadingId(templateId);
    try {
      const formData = new FormData();
      formData.append('template', file);
      await apiClient.post(`${templateEndpoint}/${templateId}`, formData);
      toast.success(`${TEMPLATES.find(t => t.id === templateId).name} template uploaded!`);
    } catch (error) {
      toast.error(error.message || 'Failed to upload template.');
    } finally {
      setUploadingId(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      {/* Header */}
      <div>
        <h1 className="text-2xl sm:text-3xl font-bold text-gray-900 tracking-tight">Document Builder</h1>
        <p className="text-sm text-gray-500 mt-1">
          Upload a fillable PDF to use its layout for generated documents and email attachments where available.
        </p>
      </div>

      <input type="file" accept="application/pdf" className="hidden" ref={fileInputRef} onChange={(e) => handleFileUpload(e, activeTemplateId)} />

      <div className="flex flex-col lg:flex-row gap-6">
        {/* Left: Template Cards */}
        <div className="w-full lg:w-1/2 space-y-3">
          {TEMPLATES.map((tmpl) => {
            const isActive = activeTemplateId === tmpl.id;
            return (
              <div
                key={tmpl.id}
                onClick={() => setActiveTemplateId(tmpl.id)}
                className={[
                  'group p-5 rounded-3xl border-2 cursor-pointer transition-all duration-200',
                  isActive
                    ? 'border-gray-900 bg-white shadow-sm'
                    : 'border-gray-100 bg-white hover:border-gray-300 hover:shadow-[0_4px_12px_-4px_rgba(0,0,0,0.06)]',
                ].join(' ')}
              >
                <div className="flex items-center justify-between gap-4">
                  <div className="flex items-center gap-4">
                    <div className={`w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 transition-all duration-200 ${isActive ? 'bg-gray-900 text-white' : 'bg-gray-100 text-gray-500 group-hover:bg-gray-200'}`}>
                      <FileText size={18} />
                    </div>
                    <div>
                      <p className="text-sm font-bold text-gray-900">{tmpl.name}</p>
                      <p className="text-xs text-gray-400 mt-0.5">{tmpl.description}</p>
                    </div>
                  </div>
                </div>

                {isActive && (
                  <div className="mt-4 pt-4 border-t border-gray-100 flex justify-end">
                    <Button
                      variant="primary"
                      size="sm"
                      leftIcon={<Upload size={14} />}
                      disabled={uploadingId === tmpl.id}
                      onClick={(e) => { e.stopPropagation(); fileInputRef.current?.click(); }}
                    >
                      {uploadingId === tmpl.id ? 'Uploading...' : 'Upload PDF'}
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Right: Placeholder Guide */}
        <div className="w-full lg:w-1/2 lg:sticky lg:top-8">
          <div className="bg-white rounded-3xl border border-gray-100 overflow-hidden">
            {/* Header */}
            <div className="px-6 py-5 border-b border-gray-100 flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl bg-gray-100 flex items-center justify-center">
                <CheckCircle2 size={16} className="text-gray-600" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-gray-900">Placeholder Mapping</h3>
                <p className="text-xs text-gray-400">{activeTemplate?.name}</p>
              </div>
            </div>

            {/* Description */}
            <div className="px-6 py-4 border-b border-gray-50">
              <p className="text-xs text-gray-500 leading-relaxed">
                Name your PDF text fields exactly as shown. Include every required field and leave room for long names and lists.
              </p>
            </div>

            {/* Placeholder List */}
            <div className="px-6 py-4 space-y-2">
              {fieldsError && <p role="alert" className="text-sm text-red-700">{fieldsError}</p>}
              {!fields && !fieldsError && <p role="status" className="text-sm text-gray-500">Loading field names…</p>}
              {fields && [...fields.required, ...fields.optional].map(name => (
                <div key={name} className="flex items-center justify-between gap-2 rounded-xl bg-gray-50 px-3 py-2">
                  <code className="break-all text-xs font-semibold text-gray-900">{name}</code>
                  <span className="text-xs text-gray-600">{fields.required.includes(name) ? 'Required' : 'Optional'}</span>
                </div>
              ))}
            </div>

            {/* Footer Note */}
            <div className="px-6 py-4 border-t border-gray-100 bg-gray-50/50">
              <div className="flex items-start gap-2.5">
                <AlertCircle size={14} className="text-gray-400 shrink-0 mt-0.5" />
                <p className="text-[11px] text-gray-500 leading-relaxed">
                  Generated documents use the built-in layout if the uploaded fields cannot fit the record’s values.
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default DocumentBuilder;
