import { useState, useEffect } from 'react';
import { Search, Loader2, RefreshCw, Shield, User, Power } from 'lucide-react';
import Select from '../../components/ui/Select';
import apiClient from '../../utils/apiClient';
import toast from 'react-hot-toast';
import useAuthStore from '../../store/authStore';
import { ROLES } from '../../utils/constants';
import Button from '../../components/ui/Button';
import { PAGE_SIZE } from '../../components/shared/PaginatedList';

const UsersManagement = () => {
  const currentUser = useAuthStore((s) => s.user);
  const [users, setUsers] = useState([]);
  const [roles, setRoles] = useState([]);
  const [searchTerm, setSearchTerm] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState('');
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [updatingId, setUpdatingId] = useState(null);
  const [revision, setRevision] = useState(0);
  const [loaded, setLoaded] = useState(null);
  const [showCreate, setShowCreate] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');

  const params = new URLSearchParams({ page, limit: PAGE_SIZE });
  if (appliedSearch) params.set('search', appliedSearch);
  if (roleFilter) params.set('role', roleFilter);
  const url = `/api/admin/users?${params}`;
  const currentUserId = currentUser?.userId;
  const loading = loaded?.url !== url || loaded.revision !== revision;

  useEffect(() => {
    let active = true;
    apiClient.get(url).then(res => {
      if (active && res?.success) {
        // Pin currently logged-in admin to the very top
        const sorted = [...res.data].sort((a, b) => {
          const aIsMe = a.user_id === currentUserId;
          const bIsMe = b.user_id === currentUserId;
          if (aIsMe && !bIsMe) return -1;
          if (!aIsMe && bIsMe) return 1;
          return 0;
        });
        setUsers(sorted);
        setTotal(res.meta?.total || 0);
      }
    }).catch(() => {
      if (active) toast.error('Failed to load users');
    }).finally(() => {
      if (active) setLoaded({ url, revision });
    });
    return () => { active = false; };
  }, [url, revision, currentUserId]);

  useEffect(() => {
    let cancelled = false;
    apiClient.get('/api/admin/roles').then(result => {
      if (!cancelled) setRoles(result.data.map(role => ({ id: role.role_id, name: role.role_name })));
    }).catch(() => { if (!cancelled) toast.error('Failed to load roles'); });
    return () => { cancelled = true; };
  }, []);

  const handleSearch = (e) => {
    e.preventDefault();
    setPage(1);
    setAppliedSearch(searchTerm);
    setRevision(value => value + 1);
  };

  const toggleUserStatus = async (userId, currentStatus) => {
    setUpdatingId(userId);
    const newStatus = !currentStatus;
    try {
      const res = await apiClient.patch(`/api/admin/users/${userId}/status`, { isActive: newStatus });
      if (res.success) {
        toast.success(res.message);
        setUsers(rows => rows.map(u => u.user_id === userId ? { ...u, is_active: newStatus } : u));
      }
    } catch (err) {
      toast.error(err.message || 'Failed to update user status');
    } finally {
      setUpdatingId(null);
    }
  };

  const changeUserRole = async (userId, newRoleId) => {
    setUpdatingId(userId);
    try {
      const res = await apiClient.patch(`/api/admin/users/${userId}/role`, { roleId: parseInt(newRoleId, 10) });
      if (res.success) {
        toast.success(res.message);
        setUsers(rows => rows.map(u => u.user_id === userId ? { ...u, role_id: parseInt(newRoleId, 10), role_name: res.data.role_name } : u));
      }
    } catch (err) {
      toast.error(err.message || 'Failed to update user role');
      // Re-fetch to reset the select input if failed
      setRevision(value => value + 1);
    } finally {
      setUpdatingId(null);
    }
  };

  const createAccount = async (event) => {
    event.preventDefault();
    if (creating) return;
    setCreating(true);
    setCreateError('');
    try {
      const form = new FormData(event.currentTarget);
      const result = await apiClient.post('/api/admin/users', Object.fromEntries(form));
      toast.success(result.message);
      setShowCreate(false);
      setPage(1);
      setRevision(value => value + 1);
    } catch (error) {
      setCreateError(error.message || 'Unable to create the user.');
    } finally { setCreating(false); }
  };

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">User Management</h1>
          <p className="text-sm text-gray-500 mt-1">
            Manage system access, promote staff roles, and deactivate accounts.
          </p>
        </div>
        <div className="flex flex-wrap gap-2"><Button type="button" onClick={() => {
          setShowCreate(value => !value);
          setCreateError('');
        }} disabled={creating}>{showCreate ? 'Close new user form' : 'Add user'}</Button><button
          onClick={() => setRevision(value => value + 1)}
          disabled={loading}
          className="flex items-center gap-2 bg-white px-4 py-2 rounded-2xl shadow-sm border border-gray-200 text-sm font-medium hover:bg-gray-50 disabled:opacity-50"
        >
          <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
          Refresh
        </button></div>
      </div>

      {showCreate && <form onSubmit={createAccount} className="space-y-3 rounded-lg border border-zinc-200 bg-white p-4">
        <div className="grid gap-3 sm:grid-cols-2">
          {[
            ['First name', 'firstName', 'text', 100], ['Last name', 'lastName', 'text', 100], ['Email', 'email', 'email', 255],
          ].map(([label, name, type, maxLength]) => <label key={name} className="text-sm font-medium text-zinc-700">
            {label}<input required name={name} type={type} maxLength={maxLength} className="mt-1 block w-full rounded-md border border-zinc-300 p-2" />
          </label>)}
          <label className="text-sm font-medium text-zinc-700">
            Role
            <select name="roleId" required defaultValue="" className="mt-1 block w-full rounded-md border border-zinc-300 bg-white p-2">
              <option value="" disabled>Select a role</option>
              {roles.map(role => <option key={role.id} value={role.id}>{role.name.replaceAll('_', ' ')}</option>)}
            </select>
          </label>
        </div>
        {createError && <p role="alert" className="text-sm text-red-700">{createError}</p>}
        <Button type="submit" isLoading={creating} disabled={!roles.length}>Create account and send setup link</Button>
      </form>}

      <div className="bg-white rounded-3xl shadow-sm border border-gray-100 overflow-hidden">
        {/* Filters */}
        <div className="p-4 border-b border-gray-200 bg-gray-50 flex flex-col md:flex-row gap-4 justify-between items-center">
          <form onSubmit={handleSearch} className="flex gap-2 w-full md:w-auto flex-1 max-w-md">
            <div className="relative flex-1">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" size={18} />
              <input
                type="text"
                placeholder="Search by email..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full pl-10 pr-4 py-2 border border-gray-200 rounded-2xl text-sm focus:ring-4 focus:ring-gray-100 focus:border-gray-400 transition-all"
              />
            </div>
            <button type="submit" className="px-4 py-2 bg-gray-900 text-white rounded-2xl text-sm font-medium hover:bg-gray-800">
              Search
            </button>
          </form>

          <div className="flex items-center gap-2 w-full md:w-auto">
            <Select
              value={roleFilter}
              onChange={(e) => {
                setRoleFilter(e.target.value);
                setPage(1);
              }}
              fullWidth={false}
              size="sm"
              className="min-w-[180px]"
            >
              <option value="">All Roles</option>
              {roles.map((opt) => (
                <option key={opt.id} value={opt.id}>{opt.name.replace('_', ' ')}</option>
              ))}
            </Select>
          </div>
        </div>

        {/* Table */}
        <div className="overflow-x-auto">
          <table className="w-full text-sm text-left">
            <thead className="bg-gray-50 text-gray-600 uppercase text-xs border-b">
              <tr>
                <th className="px-6 py-4 font-semibold">User Details</th>
                <th className="px-6 py-4 font-semibold">Account Role</th>
                <th className="px-6 py-4 font-semibold">Status</th>
                <th className="px-6 py-4 font-semibold text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {loading && users.length === 0 ? (
                <tr>
                  <td colSpan="4" className="px-6 py-12 text-center text-gray-500">
                    <Loader2 className="animate-spin mx-auto mb-4" size={24} />
                    Loading users...
                  </td>
                </tr>
              ) : users.length === 0 ? (
                <tr>
                  <td colSpan="4" className="px-6 py-12 text-center text-gray-500">
                    <User className="mx-auto mb-4 text-gray-400" size={32} />
                    No users found matching your filters.
                  </td>
                </tr>
              ) : (
                users.map((user) => {
                  const isProcessing = updatingId === user.user_id;
                  const isAdmin = user.role_name === ROLES.ADMIN;
                  const isMe = user.user_id === currentUserId;
                  const canEdit = !isProcessing && !isMe;
                  
                  return (
                    <tr 
                      key={user.user_id} 
                      className={`hover:bg-gray-50 hover:shadow-[0_4px_12px_-4px_rgba(0,0,0,0.06)] transition-all duration-200 ${
                        isMe 
                          ? 'bg-blue-50/50 border-l-4 border-blue-500' 
                          : !user.is_active 
                            ? 'opacity-70 bg-gray-50/50' 
                            : ''
                      }`}
                    >
                      <td className="px-6 py-4">
                        <div className="flex items-center gap-3">
                          <div className={`w-10 h-10 rounded-full flex items-center justify-center shrink-0 ${isAdmin ? 'bg-gray-100 text-gray-700' : 'bg-gray-100 text-gray-700'}`}>
                            {isAdmin ? <Shield size={18} /> : <User size={18} />}
                          </div>
                          <div>
                            <div className="font-medium text-gray-900 flex items-center gap-1.5">
                              {user.name}
                              {isMe && (
                                <span className="text-[10px] bg-gray-900 text-white font-semibold px-1.5 py-0.5 rounded-full">
                                  You
                                </span>
                              )}
                            </div>
                            <div className="text-xs text-gray-500">{user.email}</div>
                          </div>
                        </div>
                      </td>
                      <td className="px-6 py-4">
                        <Select
                          disabled={!canEdit}
                          value={user.role_id}
                          onChange={(e) => changeUserRole(user.user_id, e.target.value)}
                          fullWidth={false}
                          size="sm"
                          className="min-w-[140px]"
                        >
                          {roles.map((opt) => (
                            <option key={opt.id} value={opt.id}>{opt.name.replace('_', ' ')}</option>
                          ))}
                        </Select>
                      </td>
                      <td className="px-6 py-4">
                        <span className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold ${user.is_active ? 'bg-gray-100 text-gray-700' : 'bg-red-50 text-red-600'}`}>
                          {user.is_active ? 'Active' : 'Inactive'}
                        </span>
                      </td>
                      <td className="px-6 py-4 text-right">
                        <button
                          onClick={() => toggleUserStatus(user.user_id, user.is_active)}
                          disabled={!canEdit}
                          className={`flex items-center gap-1.5 justify-center ml-auto px-4 py-2 rounded-2xl text-xs font-medium transition-all ${isProcessing || isMe ? 'opacity-50 cursor-not-allowed' : ''} ${user.is_active ? 'bg-white border border-gray-200 text-gray-700 hover:bg-gray-50 hover:border-gray-300' : 'bg-gray-900 text-white hover:bg-gray-800'}`}
                        >
                          {isProcessing ? <Loader2 size={14} className="animate-spin" /> : <Power size={14} />}
                          {user.is_active ? 'Deactivate' : 'Activate'}
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        {!loading && users.length > 0 && (
          <div className="px-6 py-4 border-t border-gray-100 flex items-center justify-between">
            <p className="text-xs text-gray-400">
              Showing <span className="font-semibold text-gray-700">{users.length}</span> of <span className="font-semibold text-gray-700">{total}</span> users
            </p>
            <div className="flex gap-2">
              <button 
                disabled={page === 1}
                onClick={() => setPage(p => Math.max(1, p - 1))}
                className="px-4 py-2 border border-gray-200 rounded-2xl bg-white text-sm font-medium text-gray-700 hover:bg-gray-50 hover:border-gray-300 disabled:opacity-50 transition-all"
              >
                Previous
              </button>
              <button 
                disabled={page * PAGE_SIZE >= total}
                onClick={() => setPage(p => p + 1)}
                className="px-4 py-2 bg-gray-900 text-white rounded-2xl text-sm font-medium hover:bg-gray-800 disabled:opacity-50 transition-all"
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default UsersManagement;
