import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { AnimatePresence, motion } from 'framer-motion';
import { ArrowLeft, Bell, ChevronRight, Circle, Copy, Disc3, FolderPlus, FolderOpen, Home, Lock, LogOut, MessageSquare, MoreHorizontal, Plus, Trash2, Unlock, Video, X } from 'lucide-react';
import { LibraryProject, LibraryFolder } from './Dashboard';
import StarlightLogo from '../components/StarlightLogo';
import ConfirmModal from '../components/ConfirmModal';
import PageLoading from '../components/PageLoading';
import ShareLinkModal from '../components/ShareLinkModal';
import MarqueeInput from '../components/MarqueeInput';
import { useAudio } from '../context/AudioContext';

// Production uses the same-origin Vercel /api proxy so auth cookies stay first-party.
const apiUrl = import.meta.env.PROD ? '' : (import.meta.env.VITE_API_URL || 'http://localhost:4000');

export default function Folder({ user, onLogout }) {
  const { id } = useParams();
  const navigate = useNavigate();
  const { currentTrack } = useAudio();

  const [data, setData] = useState(null);
  const [allFolders, setAllFolders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [draggingId, setDraggingId] = useState(null);
  const [isFolderMenuOpen, setIsFolderMenuOpen] = useState(false);
  const [editableTitle, setEditableTitle] = useState('');
  const [editableArtist, setEditableArtist] = useState('');
  const [isConfirmOpen, setIsConfirmOpen] = useState(false);
  const [isShareModalOpen, setIsShareModalOpen] = useState(false);

  const fetchFolder = async () => {
    try {
      const [res, workspaceRes] = await Promise.all([
        fetch(`${apiUrl}/api/folders/${id}?userId=${user.id}`),
        fetch(`${apiUrl}/api/workspace?userId=${encodeURIComponent(user.id)}`),
      ]);
      if (!res.ok) { navigate('/library'); return; }
      const json = await res.json();
      setData(json);
      if (workspaceRes.ok) {
        const workspace = await workspaceRes.json();
        setAllFolders(workspace.folders || []);
      }
      setEditableTitle(json.folder?.title || json.folder?.name || 'Folder');
      setEditableArtist(json.folder?.artist || '');
    } catch {
      navigate('/library');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setLoading(true);
    setData(null);
    fetchFolder();
  }, [id]);

  const saveFolderMetadata = async (folderId, updates) => {
    const res = await fetch(`${apiUrl}/api/folders/${folderId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...updates, userId: user.id }),
    });
    if (res.ok) {
      const saved = await res.json();
      if (folderId === id) {
        // Updating the current folder title
        setData((prev) => ({ ...prev, folder: saved.folder || saved }));
      } else {
        setData((prev) => ({
          ...prev,
          folders: prev.folders.map((f) => (f.id === folderId ? saved.folder || saved : f)),
        }));
      }
    }
  };

  const saveCurrentFolder = async () => {
    const nextTitle = editableTitle.trim() || 'Untitled folder';
    const nextArtist = editableArtist.trim() || '';
    setEditableTitle(nextTitle);
    setEditableArtist(nextArtist);
    await saveFolderMetadata(id, { title: nextTitle, artist: nextArtist });
  };

  const toggleVisibility = async () => {
    const visibility = data?.folder?.visibility === 'public' ? 'private' : 'public';
    await saveFolderMetadata(id, { title: editableTitle, artist: editableArtist, visibility });
    setIsFolderMenuOpen(false);
  };

  const createProject = async () => {
    const res = await fetch(`${apiUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: user.id, title: 'Untitled project', artist: user.name, folderId: id }),
    });
    const json = await res.json();
    if (res.ok) navigate(`/project/${json.id}`);
  };

  const createSubFolder = async () => {
    const res = await fetch(`${apiUrl}/api/folders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: user.id, title: 'Untitled folder', artist: user.name, parentFolderId: id }),
    });
    const json = await res.json();
    if (res.ok) setData((prev) => ({ ...prev, folders: [json, ...prev.folders] }));
  };

  const moveItem = async (itemId, itemType, targetFolderId) => {
    if (itemType === 'project') {
      setData((prev) => ({ ...prev, projects: prev.projects.filter((p) => p.id !== itemId) }));
      await fetch(`${apiUrl}/api/projects/${itemId}/move`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: user.id, folderId: targetFolderId }),
      });
    } else if (itemType === 'folder') {
      setData((prev) => ({ ...prev, folders: prev.folders.filter((f) => f.id !== itemId) }));
      await fetch(`${apiUrl}/api/folders/${itemId}/move`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: user.id, parentFolderId: targetFolderId }),
      });
    }
    setDraggingId(null);
  };

  const moveProjectToLibrary = (projectId) => moveItem(projectId, 'project', null);

  const deleteItem = async (itemId, itemType) => {
    if (itemType === 'project') {
      try {
        const res = await fetch(`${apiUrl}/api/projects/${itemId}?userId=${encodeURIComponent(user.id)}`, { method: 'DELETE' });
        if (!res.ok) throw new Error((await res.json()).error || 'Failed to delete project');
        setData((prev) => ({ ...prev, projects: prev.projects.filter((p) => p.id !== itemId) }));
      } catch (err) { alert(err.message); console.error(err); }
    } else if (itemType === 'folder') {
      try {
        const res = await fetch(`${apiUrl}/api/folders/${itemId}?userId=${encodeURIComponent(user.id)}`, { method: 'DELETE' });
        if (!res.ok) throw new Error((await res.json()).error || 'Failed to delete folder');
        setData((prev) => ({
          ...prev,
          folders: prev.folders.filter((f) => f.id !== itemId),
          projects: prev.projects.map((p) => p.folderId === itemId ? { ...p, folderId: prev.folder?.id || null } : p)
        }));
      } catch (err) { alert(err.message); console.error(err); }
    }
  };


  const handleDeleteClick = (e) => {
    setIsFolderMenuOpen(false);
    setIsConfirmOpen(true);
  };

  const confirmDelete = async () => {
    setIsConfirmOpen(false);
    try {
      const res = await fetch(`${apiUrl}/api/folders/${id}?userId=${encodeURIComponent(user.id)}`, { method: 'DELETE' });
      if (!res.ok) throw new Error((await res.json()).error || 'Failed to delete folder');
      navigate('/library');
    } catch (err) {
      alert(err.message);
      console.error(err);
    }
  };

  const [isAddMenuOpen, setIsAddMenuOpen] = useState(false);

  if (loading) return <PageLoading />;

  const folder = data?.folder;
  const folders = data?.folders || [];
  const projects = data?.projects || [];
  const tracks = data?.tracks || [];
  const breadcrumbs = data?.breadcrumbs || [];
  const isEmpty = folders.length === 0 && projects.length === 0;

  return (
    <div className="min-h-screen bg-primary-background px-4 py-4 pb-32 text-primary-label sm:px-8 sm:py-6 md:pb-28 lg:px-14 lg:py-8">
      {isAddMenuOpen && (
        <div className="fixed inset-0 z-40" onClick={() => setIsAddMenuOpen(false)} />
      )}

      {/* Header */}
      <header className="sticky top-0 z-50 flex flex-wrap items-center justify-between gap-3 bg-transparent pb-4">
        <div className="min-w-0 flex-1">
          <nav className="flex min-w-0 items-center gap-2 overflow-hidden text-sm text-accent" aria-label="Breadcrumb">
            <Link to="/library" className="flex shrink-0 items-center gap-1 transition-colors hover:text-primary-label">
              <Home className="h-4 w-4" />
              Library
            </Link>
            {breadcrumbs.map((crumb) => (
              <span key={crumb.id} className="flex min-w-0 shrink items-center gap-2">
                <ChevronRight className="h-4 w-4 shrink-0 opacity-50" />
                <Link to={`/folder/${crumb.id}`} className="truncate transition-colors hover:text-primary-label">
                  {crumb.title}
                </Link>
              </span>
            ))}
            <ChevronRight className="h-4 w-4 shrink-0 opacity-50" />
            <span className="min-w-0 truncate font-semibold text-primary-label">{folder?.title || folder?.name || 'Folder'}</span>
          </nav>
          <div className="mt-2 max-w-2xl overflow-hidden">
            <MarqueeInput
              value={editableTitle}
              onChange={(event) => setEditableTitle(event.target.value)}
              onBlur={saveCurrentFolder}
              className="w-full"
              textClassName="text-3xl font-bold tracking-tight text-primary-label sm:text-4xl"
              placeholder="Folder title"
            />
            <div className="mt-1 flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.14em] text-secondary-label">
              {folder?.visibility === 'private' ? <Lock className="h-3.5 w-3.5" /> : <Unlock className="h-3.5 w-3.5" />}
              {folder?.visibility === 'private' ? 'Private' : 'Public'}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2 sm:gap-3">
          
          <div className="relative">
            <button
              onClick={() => { setIsFolderMenuOpen((o) => !o); setIsAddMenuOpen(false); }}
              className="grid h-12 w-12 place-items-center rounded-3xl bg-shading text-primary-label transition-colors hover:bg-highlight"
              aria-label="Folder options"
            >
              <MoreHorizontal className="h-5 w-5" />
            </button>
            <AnimatePresence>
              {isFolderMenuOpen && (
                <motion.div
                  initial={{ opacity: 0, scale: 0.95, y: -10 }}
                  animate={{ opacity: 1, scale: 1, y: 0 }}
                  exit={{ opacity: 0, scale: 0.95, y: -10 }}
                  transition={{ duration: 0.15 }}
                  className="absolute right-0 top-14 z-50 w-48 rounded-[1rem] border border-border panel-bg p-2 shadow-2xl origin-top-right"
                >
                  <button onClick={() => {
                    setIsShareModalOpen(true);
                    setIsFolderMenuOpen(false);
                  }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm font-semibold text-primary-label hover:bg-highlight transition-colors">
                    <Copy className="h-4 w-4 text-accent" />
                    Copy share link
                  </button>
                  {data?.folder?.userId === user.id && (
                    <button onClick={toggleVisibility} className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm font-semibold text-primary-label hover:bg-highlight transition-colors">
                      {data?.folder?.visibility === 'private' ? <Lock className="h-4 w-4" /> : <Unlock className="h-4 w-4" />}
                      {data?.folder?.visibility === 'private' ? 'Private · Make public' : 'Public · Make private'}
                    </button>
                  )}
                  <button onClick={handleDeleteClick} className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm font-semibold text-red-500 hover:bg-red-500/10 transition-colors">
                    <Trash2 className="h-4 w-4" />
                    Delete folder
                  </button>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {onLogout && (
            <button onClick={onLogout} className="grid h-12 w-12 place-items-center rounded-3xl bg-shading text-primary-label transition-colors hover:bg-highlight" aria-label="Log out">
              <LogOut className="h-5 w-5" />
            </button>
          )}
        </div>
      </header>

      {/* Grid */}
      <main className="mx-auto flex min-h-[calc(100vh-22rem)] max-w-4xl items-start justify-center py-4 pb-36">
        {isEmpty ? (
          <div className="flex flex-col items-center justify-center gap-4 pt-16 text-center">
            <Disc3 className="h-12 w-12 text-secondary-label" />
            <h2 className="text-2xl font-semibold">This folder is empty</h2>
            <p className="text-secondary-label">Drag projects here or create new ones inside this folder.</p>
          </div>
        ) : (
          <div className="grid w-full grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 justify-items-center gap-x-6 gap-y-10 lg:gap-x-8 lg:gap-y-12">
            {folders.map((subFolder) => {
              const subProjects = projects.filter((p) => p.folderId === subFolder.id);
              return (
                <LibraryFolder
                  key={subFolder.id}
                  folder={subFolder}
                  projects={subProjects}
                  tracks={tracks}
                  folders={allFolders.length ? allFolders : (data?.folders || [])}
                  onSave={saveFolderMetadata}
                  onDrop={moveItem}
                  onDragStart={() => setDraggingId(subFolder.id)}
                  isDragging={draggingId === subFolder.id}
                  onDelete={deleteItem}
                  onMove={(folderId, targetFolderId) => moveItem(folderId, 'folder', targetFolderId)}
                />
              );
            })}
            {projects.filter((p) => !p.folderId || p.folderId === id).map((project) => (
              <LibraryProject
                key={project.id}
                project={project}
                tracks={tracks}
                folders={allFolders.length ? allFolders : (data?.folders || [])}
                onDragStart={() => setDraggingId(project.id)}
                isDragging={draggingId === project.id}
                onDelete={deleteItem}
                onMoveOut={moveProjectToLibrary}
                onMove={(projectId, targetFolderId) => moveItem(projectId, 'project', targetFolderId)}
              />
            ))}
          </div>
        )}
      </main>

      {/* Desktop Add Button */}
      <div className={`fixed bottom-6 z-[60] hidden md:block h-[3.25rem] w-[4.5rem] ${currentTrack ? 'left-6' : 'right-4 sm:right-8 lg:right-12'}`}>
        <AnimatePresence>
          {isAddMenuOpen && (
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              transition={{ duration: 0.15 }}
              className="absolute bottom-full right-0 mb-3 w-52 max-w-[calc(100vw-1.5rem)] rounded-2xl panel-bg border border-border p-2 shadow-2xl backdrop-blur-xl origin-bottom-right"
            >
              <button onClick={createSubFolder} className="flex min-h-11 w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm font-semibold text-primary-label hover:bg-highlight transition-colors">
                <FolderPlus className="h-4 w-4 shrink-0" />
                New Folder
              </button>
              <button onClick={createProject} className="flex min-h-11 w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm font-semibold text-primary-label hover:bg-highlight transition-colors">
                <Plus className="h-4 w-4 shrink-0" />
                New Project
              </button>
            </motion.div>
          )}
        </AnimatePresence>
        <button
          onClick={() => { setIsAddMenuOpen((o) => !o); setIsFolderMenuOpen(false); }}
          className="folder-add-button grid place-items-center shadow-2xl transition-transform hover:scale-105"
          aria-label="Add"
        >
          {isAddMenuOpen ? <X className="h-5 w-5" /> : <Plus className="h-5 w-5" />}
        </button>
      </div>

      {/* Mobile Add Button */}
      <div className={`fixed bottom-6 z-[60] md:hidden block h-[3.25rem] w-[4.5rem] ${currentTrack ? 'left-3' : 'left-1/2 -translate-x-1/2'}`}>
        <AnimatePresence>
          {isAddMenuOpen && (
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              transition={{ duration: 0.15 }}
              className="absolute bottom-full right-0 mb-3 w-52 max-w-[calc(100vw-1.5rem)] rounded-2xl panel-bg border border-border p-2 shadow-2xl backdrop-blur-xl origin-bottom-right"
            >
              <button onClick={createSubFolder} className="flex min-h-11 w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm font-semibold text-primary-label hover:bg-highlight transition-colors">
                <FolderPlus className="h-4 w-4 shrink-0" />
                New Folder
              </button>
              <button onClick={createProject} className="flex min-h-11 w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm font-semibold text-primary-label hover:bg-highlight transition-colors">
                <Plus className="h-4 w-4 shrink-0" />
                New Project
              </button>
            </motion.div>
          )}
        </AnimatePresence>
        <button
          onClick={() => { setIsAddMenuOpen((o) => !o); setIsFolderMenuOpen(false); }}
          className="folder-add-button grid place-items-center shadow-2xl transition-transform hover:scale-105"
          aria-label="Add"
        >
          {isAddMenuOpen ? <X className="h-5 w-5" /> : <Plus className="h-5 w-5" />}
        </button>
      </div>

      
      <ConfirmModal
        isOpen={isConfirmOpen}
        onClose={() => setIsConfirmOpen(false)}
        onConfirm={confirmDelete}
        title="Delete folder?"
        message="Are you sure you want to delete this folder? Projects inside it will be moved to the library root."
        confirmText="Delete"
      />

      <ShareLinkModal
        isOpen={isShareModalOpen}
        onClose={() => setIsShareModalOpen(false)}
        type="folder"
        targetId={id}
        userId={user?.id}
      />
    </div>
  );
}
