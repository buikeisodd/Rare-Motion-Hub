const fs = require('fs');
const path = require('path');
const { Track, Project } = require('../models');
const { readDB, writeDB, ensureDBShape } = require('../utils/dbHelper');
const {
  makeId,
  publicUser,
  normalizeTrack,
  notifyListen,
  findAccessibleTrack,
  trackOwnerId,
  trackMediaPath,
  noteMemoDir,
  downloadFile,
  BASE_URL
} = require('../utils/helpers');
const { runDemucs, convertToWav, findStemOutputDir } = require('../services/audio.service');
const { getOrSetCache, invalidateCache } = require('../config/redis');
const { cloudinary, hasCloudinaryConfig, cloudName } = require('../config/cloudinary');
const { ensureUserDir, removeDirIfExists, removeFileIfExists, uploadDir, stemsDir } = require('../utils/fileHelper');
const { AppError } = require('../middlewares/error.middleware');

const conversionJobs = {};
const stemJobs = {};

const canonicalCommentTrack = (db, track) => {
  const sourceId = track?.sourceTrackId || track?.sourceItemId;
  return (sourceId && db.tracks.find((item) => item.id === sourceId)) || track;
};

const storeMemoFile = async (file, userId, trackId) => {
  if (hasCloudinaryConfig) {
    try {
      const uploadResult = await cloudinary.uploader.upload_large(file.path, {
        resource_type: 'video',
        folder: 'raremotionhub/memos'
      });
      removeFileIfExists(file.path);
      return { filename: null, url: uploadResult.secure_url };
    } catch (err) {
      console.error('Cloudinary memo upload failed, using local storage fallback:', err.message);
    }
  }
  const memoDir = noteMemoDir({ userId, uploader: { id: userId }, id: trackId });
  fs.mkdirSync(memoDir, { recursive: true });
  const filename = path.basename(file.filename || `${Date.now()}-${file.originalname || 'memo'}`).replace(/\s+/g, '_');
  const destination = path.join(memoDir, filename);
  if (path.resolve(file.path) !== path.resolve(destination)) fs.renameSync(file.path, destination);
  return { filename, url: null };
};

const storeTrackFile = async (file, userId, folder = 'raremotionhub/tracks') => {
  if (hasCloudinaryConfig) {
    try {
      const uploadResult = await cloudinary.uploader.upload_large(file.path, {
        resource_type: 'video',
        folder
      });
      removeFileIfExists(file.path);
      return { filename: null, url: uploadResult.secure_url };
    } catch (err) {
      console.error('Cloudinary track upload failed, using local storage fallback:', err.message);
    }
  }

  const userDir = ensureUserDir(uploadDir, userId);
  const safeName = path.basename(file.filename || `${Date.now()}-${file.originalname || 'track'}`).replace(/\s+/g, '_');
  const finalPath = path.join(userDir, safeName);
  if (path.resolve(file.path) !== path.resolve(finalPath)) {
    fs.renameSync(file.path, finalPath);
  }
  return {
    filename: safeName,
    url: `${BASE_URL}/uploads/${userId}/${safeName}`
  };
};

const storeTrackLocally = (file, userId) => {
  const userDir = ensureUserDir(uploadDir, userId);
  const safeName = path.basename(file.filename || `${Date.now()}-${file.originalname || 'track'}`).replace(/\s+/g, '_');
  const finalPath = path.join(userDir, safeName);
  if (path.resolve(file.path) !== path.resolve(finalPath)) fs.renameSync(file.path, finalPath);
  return { filename: safeName, url: `${BASE_URL}/uploads/${userId}/${safeName}`, path: finalPath };
};

const promoteTrackToCloudinary = async (track, localPath, userId) => {
  if (!hasCloudinaryConfig) return;
  let uploadResult = null;
  try {
    uploadResult = await cloudinary.uploader.upload_large(localPath, {
      resource_type: 'video',
      folder: 'raremotionhub/tracks'
    });
    const db = ensureDBShape(await readDB());
    const index = db.tracks.findIndex((item) => item.id === track.id);
    if (index === -1) {
      await cloudinary.uploader.destroy(uploadResult.public_id, { resource_type: uploadResult.resource_type || 'video' }).catch(() => {});
      removeFileIfExists(localPath);
      return;
    }
    // A newer replacement may have completed while this upload was processing.
    // Never let an older Cloudinary job overwrite the newer active URL.
    if (db.tracks[index].url !== track.url || db.tracks[index].filename !== track.filename) {
      await cloudinary.uploader.destroy(uploadResult.public_id, { resource_type: uploadResult.resource_type || 'video' }).catch(() => {});
      removeFileIfExists(localPath);
      return;
    }
    const updated = { ...db.tracks[index], filename: null, url: uploadResult.secure_url, publicId: uploadResult.public_id, resourceType: uploadResult.resource_type, format: uploadResult.format, duration: uploadResult.duration || db.tracks[index].duration || 0, size: uploadResult.bytes || db.tracks[index].size, storageProvider: 'cloudinary', playbackStatus: 'ready' };
    updated.versions = (updated.versions || []).map((version) => version.id === updated.activeVersionId ? { ...version, filename: null, url: uploadResult.secure_url, publicId: uploadResult.public_id, resourceType: uploadResult.resource_type, format: uploadResult.format, duration: uploadResult.duration || version.duration || 0, size: uploadResult.bytes || version.size, storageProvider: 'cloudinary', playbackStatus: 'ready' } : version);
    db.tracks[index] = updated;
    await writeDB(db);
    invalidateCache(`workspace:${userId}`);
    if (track.projectId) invalidateCache(`project:${track.projectId}:${userId}`);
    removeFileIfExists(localPath);
  } catch (error) {
    console.error('Background Cloudinary track upload failed; local playback remains active:', error.message);
    if (uploadResult?.public_id) await cloudinary.uploader.destroy(uploadResult.public_id, { resource_type: uploadResult.resource_type || 'video' }).catch(() => {});
    removeFileIfExists(localPath);
    try {
      const db = ensureDBShape(await readDB());
      const current = db.tracks.find((item) => item.id === track.id);
      if (current && current.activeVersionId) {
        current.playbackStatus = 'failed';
        current.filename = null;
        current.url = null;
        current.versions = (current.versions || []).map((version) => version.id === current.activeVersionId ? { ...version, filename: null, url: null, playbackStatus: 'failed' } : version);
        await writeDB(db);
      }
    } catch (statusError) {
      console.error('Could not persist failed media status:', statusError.message);
    }
  }
};

const uploadTrackController = async (req, res, next) => {
  try {
    if (!req.file) return next(new AppError('No audio file uploaded', 400));
    const { title, projectId, artist, producer } = req.body;
    const userId = req.userId;
    const db = ensureDBShape(await readDB());
    const uploader = db.users.find(u => u.id === userId);
    if (!uploader) {
      if (req.file) removeFileIfExists(req.file.path);
      return next(new AppError('Unauthorized user.', 401));
    }
    if (projectId && !db.projects.some((project) => project.id === projectId && project.userId === userId && !project.sourceProjectId)) {
      if (req.file) removeFileIfExists(req.file.path);
      return next(new AppError('Project not found', 404));
    }
    
    // Acknowledge the upload from the server's persistent disk immediately.
    // Cloudinary promotion runs after the response so Render's request timeout
    // cannot turn a completed upload into a client-side network error.
    const storedFile = storeTrackLocally(req.file, userId);
    
    const trackId = makeId();
    const newTrack = {
      id: trackId,
      userId,
      projectId: projectId || null,
      title: typeof title === 'string' && title.trim() ? title.trim() : path.basename(req.file.originalname || 'Untitled track', path.extname(req.file.originalname || '')),
      artist: artist || '',
      producer: producer || '',
      filename: storedFile.filename,
      mimeType: req.file.mimetype,
      size: req.file.size,
      url: storedFile.url,
      uploader: { id: uploader.id, name: uploader.name },
      uploadedAt: new Date().toISOString()
    };
    
    db.tracks.push(newTrack);
    await writeDB(db);
    invalidateCache(`workspace:${userId}`);
    if (projectId) invalidateCache(`project:${projectId}:${userId}`);
    res.json({ track: normalizeTrack(newTrack) });
    if (storedFile.path) promoteTrackToCloudinary(newTrack, storedFile.path, userId);
  } catch (error) {
    next(error);
  }
};

const promoteVersionToCloudinary = async (trackId, versionId, localPath, userId) => {
  if (!hasCloudinaryConfig || !localPath || !fs.existsSync(localPath)) return;
  let uploadResult = null;
  try {
    uploadResult = await cloudinary.uploader.upload_large(localPath, {
      resource_type: 'video',
      folder: 'raremotionhub/track-versions'
    });
    const db = ensureDBShape(await readDB());
    const track = db.tracks.find((item) => item.id === trackId);
    const version = track?.versions?.find((item) => item.id === versionId);
    if (!version) {
      await cloudinary.uploader.destroy(uploadResult.public_id, { resource_type: uploadResult.resource_type || 'video' }).catch(() => {});
      removeFileIfExists(localPath);
      return;
    }
    version.filename = null;
    version.url = uploadResult.secure_url;
    version.publicId = uploadResult.public_id;
    version.resourceType = uploadResult.resource_type;
    version.format = uploadResult.format;
    version.duration = uploadResult.duration || version.duration || 0;
    version.size = uploadResult.bytes || version.size;
    version.storageProvider = 'cloudinary';
    version.playbackStatus = 'ready';
    await writeDB(db);
    invalidateCache(`workspace:${userId}`);
    if (track.projectId) invalidateCache(`project:${track.projectId}:${userId}`);
    removeFileIfExists(localPath);
  } catch (error) {
    console.error('Background Cloudinary version upload failed; local fallback remains active:', error.message);
    if (uploadResult?.public_id) await cloudinary.uploader.destroy(uploadResult.public_id, { resource_type: uploadResult.resource_type || 'video' }).catch(() => {});
    removeFileIfExists(localPath);
    try {
      const db = ensureDBShape(await readDB());
      const track = db.tracks.find((item) => item.id === trackId);
      const version = track?.versions?.find((item) => item.id === versionId);
      if (version) {
        version.filename = null;
        version.url = null;
        version.playbackStatus = 'failed';
        await writeDB(db);
      }
    } catch (statusError) {
      console.error('Could not persist failed version status:', statusError.message);
    }
  }
};

const getTrackUploadSignature = (req, res, next) => {
  try {
    if (!hasCloudinaryConfig) return next(new AppError('Cloudinary storage is not configured.', 503));
    const timestamp = Math.floor(Date.now() / 1000);
    const folder = 'raremotionhub/tracks';
    const signature = cloudinary.utils.api_sign_request({ folder, timestamp }, process.env.CLOUDINARY_API_SECRET);
    res.json({ timestamp, folder, signature, apiKey: process.env.CLOUDINARY_API_KEY, cloudName, resourceType: 'video' });
  } catch (error) {
    next(error);
  }
};

const createCloudinaryTrack = async (req, res, next) => {
  try {
    const { title, originalFilename, artist, producer, projectId, secureUrl, publicId, resourceType, format, bytes, duration } = req.body || {};
    const userId = req.userId;
    if (!secureUrl || !publicId) return next(new AppError('Cloudinary upload metadata is incomplete.', 400));
    const db = ensureDBShape(await readDB());
    const uploader = db.users.find((user) => user.id === userId);
    if (!uploader) return next(new AppError('Unauthorized user.', 401));
    if (projectId && !db.projects.some((project) => project.id === projectId && project.userId === userId && !project.sourceProjectId)) {
      return next(new AppError('Project not found', 404));
    }
    const versionId = makeId();
    const originalTitle = typeof originalFilename === 'string' && originalFilename.trim()
      ? path.basename(originalFilename.trim(), path.extname(originalFilename.trim()))
      : '';
    const resolvedTitle = typeof title === 'string' && title.trim()
      ? title.trim()
      : originalTitle || 'Untitled track';
    const track = {
      id: makeId(), userId, projectId: projectId || null,
      title: resolvedTitle, artist: typeof artist === 'string' ? artist.trim() : '', producer: typeof producer === 'string' ? producer.trim() : '',
      filename: null, url: secureUrl, publicId, resourceType: resourceType || 'video',
      format: format || null, size: Number(bytes) || 0, duration: Number(duration) || 0,
      storageProvider: 'cloudinary', playbackStatus: 'ready', activeVersionId: versionId,
      mimeType: format === 'wav' ? 'audio/wav' : 'audio/mpeg',
      uploader: { id: uploader.id, name: uploader.name }, uploadedAt: new Date().toISOString(),
      versions: [{ id: versionId, label: 'Version 1', filename: null, url: secureUrl, publicId, resourceType: resourceType || 'video', format: format || null, duration: Number(duration) || 0, size: Number(bytes) || 0, mimeType: format === 'wav' ? 'audio/wav' : 'audio/mpeg', storageProvider: 'cloudinary', playbackStatus: 'ready', uploadedAt: new Date().toISOString() }]
    };
    db.tracks.push(track);
    await writeDB(db);
    invalidateCache(`workspace:${userId}`);
    if (projectId) invalidateCache(`project:${projectId}:${userId}`);
    res.status(201).json({ track: normalizeTrack(track) });
  } catch (error) {
    next(error);
  }
};

// Finalize a browser-direct Cloudinary replacement. The media bytes never
// pass through Render; this endpoint persists only the durable asset metadata.
const createCloudinaryVersion = async (req, res, next) => {
  try {
    const { secureUrl, publicId, resourceType, format, bytes, duration } = req.body || {};
    if (!secureUrl || !publicId) return next(new AppError('Cloudinary upload metadata is incomplete.', 400));
    const db = ensureDBShape(await readDB());
    const userId = req.userId;
    const trackIndex = db.tracks.findIndex((item) => item.id === req.params.id && (item.userId === userId || item.uploader?.id === userId));
    if (trackIndex === -1) return next(new AppError('Track not found', 404));

    const track = db.tracks[trackIndex];
    track.versions ||= [];
    const versionId = makeId();
    const uploadedAt = new Date().toISOString();
    const media = {
      filename: null,
      url: secureUrl,
      publicId,
      resourceType: resourceType || 'video',
      format: format || null,
      duration: Number(duration) || 0,
      size: Number(bytes) || 0,
      storageProvider: 'cloudinary',
      playbackStatus: 'ready'
    };
    track.versions.push({
      id: versionId,
      ...media,
      mimeType: /^wav$/i.test(media.format || '') ? 'audio/wav' : 'audio/mpeg',
      label: `Version ${track.versions.length + 1}`,
      uploadedAt
    });
    Object.assign(track, media, { activeVersionId: versionId, mimeType: /^wav$/i.test(media.format || '') ? 'audio/wav' : 'audio/mpeg', uploadedAt });
    db.tracks[trackIndex] = track;
    await writeDB(db);
    invalidateCache(`workspace:${userId}`);
    if (track.projectId) invalidateCache(`project:${track.projectId}:${userId}`);
    res.json({ track: normalizeTrack(track) });
  } catch (error) {
    next(error);
  }
};

const deleteTrack = async (req, res, next) => {
  try {
    const userId = req.userId;

    const track = await Track.findOne({ id: req.params.id, $or: [{ userId }, { 'uploader.id': userId }] }).lean();
    if (!track) return next(new AppError('Track not found', 404));

    const destroyedPublicIds = new Set();
    if (track.filename) {
      removeFileIfExists(trackMediaPath(track));
      (track.versions || []).forEach((version) => {
        removeFileIfExists(path.join(uploadDir, trackOwnerId(track), version.filename));
      });
    } else if (track.publicId) {
      cloudinary.uploader.destroy(track.publicId, { resource_type: track.resourceType || 'video' }).catch(console.error);
      destroyedPublicIds.add(track.publicId);
    }
    (track.versions || []).forEach((version) => {
      if (version.publicId && !destroyedPublicIds.has(version.publicId)) {
        destroyedPublicIds.add(version.publicId);
        cloudinary.uploader.destroy(version.publicId, { resource_type: version.resourceType || 'video' }).catch(console.error);
      }
    });
    removeDirIfExists(path.join(stemsDir, trackOwnerId(track), track.id));

    await Track.deleteOne({ id: req.params.id });
    invalidateCache(`workspace:${userId}`);
    if (track.projectId) invalidateCache(`project:${track.projectId}:${userId}`);
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
};

const patchTrack = async (req, res, next) => {
  try {
    const userId = req.userId;
    const db = ensureDBShape(await readDB());
    const requestedTrack = findAccessibleTrack(db, req.params.id, userId);
    if (!requestedTrack) return next(new AppError('Track not found', 404));
    const track = canonicalCommentTrack(db, requestedTrack);
    const updates = {};
    const { title, notes } = req.body;
    if (title !== undefined) {
      if (trackOwnerId(track) !== userId) return next(new AppError('Only the project owner can rename this track.', 403));
      const nextTitle = title.toString().trim();
      if (!nextTitle) return next(new AppError('Track title is required.', 400));
      updates.title = nextTitle;
    }
    if (notes !== undefined) updates.notes = notes.toString();
    Object.assign(track, updates);
    await writeDB(db);
    const updated = await Track.findOneAndUpdate({ id: track.id }, updates, { returnDocument: 'after' }).lean();
    invalidateCache(`workspace:${userId}`);
    if (requestedTrack.projectId) invalidateCache(`project:${requestedTrack.projectId}:${userId}`);
    if (track.projectId && track.projectId !== requestedTrack.projectId) invalidateCache(`project:${track.projectId}:${trackOwnerId(track)}`);
    res.json({ track: normalizeTrack(updated || track) });
  } catch (error) {
    next(error);
  }
};

const publishTrack = async (req, res, next) => {
  try {
    const userId = req.userId;
    const db = ensureDBShape(await readDB());
    const track = db.tracks.find((item) => item.id === req.params.id);
    if (!track || trackOwnerId(track) !== userId) return next(new AppError('Track not found', 404));
    const project = track.projectId ? db.projects.find((item) => item.id === track.projectId) : null;
    if (project?.visibility === 'private' && req.body.published !== false) {
      return next(new AppError('Private projects cannot be published to the feed.', 403));
    }

    const published = req.body.published !== false;
    const start = Number(req.body.previewStart ?? track.previewStart ?? 0);
    const end = req.body.previewEnd === '' || req.body.previewEnd === null || req.body.previewEnd === undefined
      ? track.previewEnd
      : Number(req.body.previewEnd);
    if (!Number.isFinite(start) || start < 0 || (end !== undefined && end !== null && (!Number.isFinite(end) || end <= start))) {
      return next(new AppError('Preview timing is invalid.', 400));
    }
    track.isPublished = published;
    track.publishedAt = published ? new Date().toISOString() : null;
    if (req.body.caption !== undefined) track.feedCaption = String(req.body.caption).slice(0, 500);
    track.previewStart = start;
    track.previewEnd = end ?? null;
    track.likes ||= [];
    track.comments ||= [];
    await writeDB(db);
    invalidateCache(`workspace:${userId}`);
    if (track.projectId) invalidateCache(`project:${track.projectId}:${userId}`);
    res.json({ track: normalizeTrack(track) });
  } catch (error) {
    next(error);
  }
};

const getFeed = async (req, res, next) => {
  try {
    const db = ensureDBShape(await readDB());
    const viewer = db.users.find((user) => user.id === req.userId);
    const following = new Set(viewer?.following || []);
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 50);
    let cursor = null;
    if (req.query.cursor) {
      try {
        cursor = JSON.parse(Buffer.from(String(req.query.cursor), 'base64url').toString('utf8'));
      } catch {
        return next(new AppError('Invalid feed cursor.', 400));
      }
    }
    const publishedTracks = db.tracks
      .filter((track) => {
        if (!track.isPublished || (!track.url && !track.filename)) return false;
        const project = track.projectId ? db.projects.find((item) => item.id === track.projectId) : null;
        if (project?.visibility === 'private') return false;
        let folder = project?.folderId ? db.folders.find((item) => item.id === project.folderId) : null;
        while (folder) {
          if (folder.visibility === 'private') return false;
          folder = folder.parentFolderId ? db.folders.find((item) => item.id === folder.parentFolderId) : null;
        }
        return true;
      })
      .sort((a, b) => {
        const dateDifference = new Date(b.publishedAt || b.uploadedAt) - new Date(a.publishedAt || a.uploadedAt);
        return dateDifference || String(b.id).localeCompare(String(a.id));
      });
    const followedTracks = publishedTracks.filter((track) => {
      const ownerId = trackOwnerId(track);
      return ownerId === req.userId || following.has(ownerId) || (track.reposts || []).some((repost) => following.has(repost.userId));
    });
    const discoveryTracks = publishedTracks.filter((track) => {
      const ownerId = trackOwnerId(track);
      return ownerId !== req.userId && !following.has(ownerId);
    });
    if (!cursor) {
      for (let index = discoveryTracks.length - 1; index > 0; index -= 1) {
        const randomIndex = Math.floor(Math.random() * (index + 1));
        [discoveryTracks[index], discoveryTracks[randomIndex]] = [discoveryTracks[randomIndex], discoveryTracks[index]];
      }
      followedTracks.push(...discoveryTracks.slice(0, Math.min(4, discoveryTracks.length)));
      followedTracks.sort((a, b) => {
        const dateDifference = new Date(b.publishedAt || b.uploadedAt) - new Date(a.publishedAt || a.uploadedAt);
        return dateDifference || String(b.id).localeCompare(String(a.id));
      });
    }
    const pageTracks = followedTracks.filter((track) => {
      if (!cursor?.timestamp) return true;
      const timestamp = new Date(track.publishedAt || track.uploadedAt).getTime();
      const cursorTimestamp = new Date(cursor.timestamp).getTime();
      return timestamp < cursorTimestamp || (timestamp === cursorTimestamp && String(track.id) < String(cursor.id || ''));
    }).slice(0, limit + 1);
    const hasMore = pageTracks.length > limit;
    const items = pageTracks.slice(0, limit)
      .map((track) => {
        const owner = db.users.find((user) => user.id === trackOwnerId(track));
        const project = db.projects.find((item) => item.id === track.projectId);
        return {
          ...normalizeTrack(track),
          owner: owner ? { id: owner.id, name: owner.name, avatarUrl: owner.avatarUrl || null } : null,
          project: project ? { id: project.id, title: project.title || project.name, coverArt: project.coverArt || null } : null,
          isFollowing: owner ? following.has(owner.id) : false,
          repostedBy: (track.reposts || [])
            .filter((repost) => repost.userId === req.userId || following.has(repost.userId))
            .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
            .slice(0, 1)
            .map((repost) => {
              const reposter = db.users.find((user) => user.id === repost.userId);
              return reposter ? { id: reposter.id, name: reposter.name, username: reposter.username, avatarUrl: reposter.avatarUrl || null } : null;
            })[0] || null,
          likeCount: (track.likes || []).length,
          likedByMe: (track.likes || []).includes(req.userId),
          savedByMe: (track.savedBy || []).includes(req.userId),
          repostCount: (track.reposts || []).length,
          repostedByMe: (track.reposts || []).some((repost) => repost.userId === req.userId),
          comments: (track.feedComments || []).map((comment) => {
            const commenter = db.users.find((user) => user.id === comment.userId);
            return { ...comment, likes: comment.likes || [], likeCount: (comment.likes || []).length, likedByMe: (comment.likes || []).includes(req.userId), user: commenter ? { id: commenter.id, name: commenter.name, avatarUrl: commenter.avatarUrl || null } : null };
          })
        };
      });
    const lastTrack = pageTracks[limit - 1];
    const nextCursor = hasMore && lastTrack
      ? Buffer.from(JSON.stringify({ timestamp: lastTrack.publishedAt || lastTrack.uploadedAt, id: lastTrack.id })).toString('base64url')
      : null;
    res.json({ items, nextCursor, hasMore });
  } catch (error) {
    next(error);
  }
};

const toggleFeedSave = async (req, res, next) => {
  try {
    const db = ensureDBShape(await readDB());
    // Feed interactions belong to the published feed record itself. Do not
    // resolve through the private-media/source-track helper here: shared or
    // versioned tracks must keep their own saved state and identity.
    const track = db.tracks.find((item) => item.id === req.params.id && item.isPublished);
    if (!track) return next(new AppError('Preview not found', 404));
    track.savedBy ||= [];
    const index = track.savedBy.indexOf(req.userId);
    if (index >= 0) track.savedBy.splice(index, 1); else track.savedBy.push(req.userId);
    await writeDB(db);
    res.json({ saved: index < 0 });
  } catch (error) { next(error); }
};

const toggleFeedRepost = async (req, res, next) => {
  try {
    const db = ensureDBShape(await readDB());
    const track = db.tracks.find((item) => item.id === req.params.id && item.isPublished);
    if (!track) return next(new AppError('Preview not found', 404));
    track.reposts ||= [];
    const index = track.reposts.findIndex((repost) => repost.userId === req.userId);
    if (index >= 0) track.reposts.splice(index, 1);
    else {
      track.reposts.push({ userId: req.userId, createdAt: new Date().toISOString() });
      const ownerId = trackOwnerId(track);
      const actor = db.users.find((user) => user.id === req.userId);
      if (ownerId && ownerId !== req.userId) db.notifications.push({ id: makeId(), userId: ownerId, type: 'repost', actor: publicUser(actor), track: { id: track.id, title: track.title }, message: `${actor?.name || 'Someone'} reposted your preview`, read: false, createdAt: new Date().toISOString() });
    }
    await writeDB(db);
    res.json({ reposted: index < 0, repostCount: track.reposts.length });
  } catch (error) { next(error); }
};

const deleteFeed = async (req, res, next) => {
  try {
    const db = ensureDBShape(await readDB());
    const track = db.tracks.find((item) => item.id === req.params.id);
    if (!track || trackOwnerId(track) !== req.userId) return next(new AppError('Preview not found', 404));
    track.isPublished = false;
    track.publishedAt = null;
    await writeDB(db);
    invalidateCache(`workspace:${req.userId}`);
    res.json({ success: true });
  } catch (error) { next(error); }
};

const toggleFeedLike = async (req, res, next) => {
  try {
    const db = ensureDBShape(await readDB());
    // Use the exact published feed record. Canonicalizing here can redirect a
    // like to its source track and makes the client appear to unlike on reload.
    const track = db.tracks.find((item) => item.id === req.params.id && item.isPublished);
    if (!track) return next(new AppError('Preview not found', 404));
    track.likes ||= [];
    const index = track.likes.indexOf(req.userId);
    const ownerId = trackOwnerId(track);
    if (index >= 0) track.likes.splice(index, 1);
    else {
      track.likes.push(req.userId);
      const actor = db.users.find((user) => user.id === req.userId);
      if (ownerId && ownerId !== req.userId) db.notifications.push({ id: makeId(), userId: ownerId, type: 'like', actor: publicUser(actor), track: { id: track.id, title: track.title }, message: `${actor?.name || 'Someone'} liked your preview`, read: false, createdAt: new Date().toISOString() });
    }
    await writeDB(db);
    if (index < 0 && ownerId && ownerId !== req.userId) await invalidateCache(`workspace:${ownerId}`);
    res.json({ liked: index < 0, likeCount: track.likes.length });
  } catch (error) { next(error); }
};

const getTrackComments = async (req, res, next) => {
  try {
    const db = ensureDBShape(await readDB());
    const track = canonicalCommentTrack(db, findAccessibleTrack(db, req.params.id, req.userId));
    if (!track) return next(new AppError('Track is not accessible', 404));
    const comments = (track.comments || []).map((comment) => {
      const commenter = db.users.find((user) => user.id === comment.userId);
      return {
        ...comment,
        likes: comment.likes || [],
        likeCount: (comment.likes || []).length,
        likedByMe: (comment.likes || []).includes(req.userId),
        user: commenter ? { id: commenter.id, name: commenter.name, avatarUrl: commenter.avatarUrl || null } : null
      };
    });
    res.json({ comments });
  } catch (error) { next(error); }
};

const addFeedComment = async (req, res, next) => {
  try {
    const text = String(req.body?.text || '').trim();
    if (!text || text.length > 500) return next(new AppError('Comment must be between 1 and 500 characters.', 400));
    const db = ensureDBShape(await readDB());
    const isFeedComment = String(req.path || req.originalUrl || '').includes('/feed/tracks/');
    // Feed comments belong to the published feed record, just like likes and
    // saves. Project comments retain the normal private-media access check.
    const track = isFeedComment
      ? db.tracks.find((item) => item.id === req.params.id && item.isPublished)
      : canonicalCommentTrack(db, findAccessibleTrack(db, req.params.id, req.userId));
    if (!track) return next(new AppError(isFeedComment ? 'Preview not found' : 'Track is not accessible', 404));
    const parentId = req.body.parentId ? String(req.body.parentId) : null;
    const commentCollection = isFeedComment ? 'feedComments' : 'comments';
    const clientRequestId = req.body.clientRequestId ? String(req.body.clientRequestId) : null;
    const existingComment = clientRequestId ? (track[commentCollection] || []).find((entry) => entry.userId === req.userId && entry.clientRequestId === clientRequestId) : null;
    if (existingComment) {
      const existingUser = db.users.find((user) => user.id === existingComment.userId);
      return res.status(200).json({ idempotent: true, comment: { ...existingComment, likes: existingComment.likes || [], likeCount: (existingComment.likes || []).length, likedByMe: (existingComment.likes || []).includes(req.userId), user: existingUser ? { id: existingUser.id, name: existingUser.name, avatarUrl: existingUser.avatarUrl || null } : null } });
    }
    if (parentId && !(track[commentCollection] || []).some((entry) => entry.id === parentId)) return next(new AppError('Comment not found', 404));
    const comment = { id: makeId(), userId: req.userId, clientRequestId, text, parentId, likes: [], createdAt: new Date().toISOString() };
    track[commentCollection] ||= [];
    track[commentCollection].push(comment);
    const actor = db.users.find((user) => user.id === req.userId);
    const parent = parentId ? track[commentCollection].find((entry) => entry.id === parentId) : null;
    const notificationTargets = new Map();
    const ownerId = trackOwnerId(track);
    if (!parentId && ownerId && ownerId !== req.userId) notificationTargets.set(ownerId, { type: 'comment', message: `${actor?.name || 'Someone'} commented on your ${isFeedComment ? 'preview' : 'track'}` });
    if (parent?.userId && parent.userId !== req.userId) notificationTargets.set(parent.userId, { type: 'comment_reply', message: `${actor?.name || 'Someone'} replied to your comment` });

    // Mentions use either @username or @display-name and notify each distinct
    // user once. Mention notifications are independent of reply notifications.
    const mentions = [...text.matchAll(/@([\w.-]+)/g)].map((match) => match[1].toLowerCase());
    db.users.forEach((mentionedUser) => {
      const handles = [mentionedUser.username, mentionedUser.name].filter(Boolean).map((value) => String(value).toLowerCase().replace(/^@/, '').replace(/\s+/g, ''));
      if (mentionedUser.id !== req.userId && handles.some((handle) => mentions.includes(handle))) {
        notificationTargets.set(mentionedUser.id, { type: 'comment_mention', message: `${actor?.name || 'Someone'} mentioned you in a comment` });
      }
    });
    notificationTargets.forEach((details, userId) => {
      db.notifications.push({
        id: makeId(), userId, type: details.type, actor: publicUser(actor),
        track: { id: track.id, title: track.title }, comment: { id: comment.id, parentId },
        message: details.message, preview: text, read: false, createdAt: new Date().toISOString()
      });
    });
    await writeDB(db);
    await Promise.all([...notificationTargets.keys()].map((recipientId) => invalidateCache(`workspace:${recipientId}`)));
    const commenter = db.users.find((user) => user.id === req.userId);
    res.status(201).json({ comment: { ...comment, likeCount: 0, likedByMe: false, user: commenter ? { id: commenter.id, name: commenter.name, avatarUrl: commenter.avatarUrl || null } : null } });
  } catch (error) { next(error); }
};

const toggleCommentLike = async (req, res, next) => {
  try {
    const db = ensureDBShape(await readDB());
    const isFeedComment = String(req.path || req.originalUrl || '').includes('/feed/tracks/');
    const track = isFeedComment
      ? db.tracks.find((item) => item.id === req.params.id && item.isPublished)
      : canonicalCommentTrack(db, findAccessibleTrack(db, req.params.id, req.userId));
    const commentCollection = isFeedComment ? 'feedComments' : 'comments';
    const comment = track?.[commentCollection]?.find((entry) => entry.id === req.params.commentId);
    if (!comment) return next(new AppError('Comment not found', 404));
    comment.likes ||= [];
    const index = comment.likes.indexOf(req.userId);
    if (index >= 0) comment.likes.splice(index, 1);
    else {
      comment.likes.push(req.userId);
      const actor = db.users.find((user) => user.id === req.userId);
      if (comment.userId && comment.userId !== req.userId) db.notifications.push({ id: makeId(), userId: comment.userId, type: 'comment_like', actor: publicUser(actor), track: { id: track.id, title: track.title }, message: `${actor?.name || 'Someone'} liked your comment`, read: false, createdAt: new Date().toISOString() });
    }
    await writeDB(db);
    if (index < 0 && comment.userId && comment.userId !== req.userId) await invalidateCache(`workspace:${comment.userId}`);
    res.json({ liked: index < 0, likeCount: comment.likes.length });
  } catch (error) { next(error); }
};

const deleteFeedComment = async (req, res, next) => {
  try {
    const db = ensureDBShape(await readDB());
    const isFeedComment = String(req.path || req.originalUrl || '').includes('/feed/tracks/');
    const track = isFeedComment
      ? db.tracks.find((item) => item.id === req.params.id && item.isPublished)
      : canonicalCommentTrack(db, findAccessibleTrack(db, req.params.id, req.userId));
    if (!track) return next(new AppError(isFeedComment ? 'Preview not found' : 'Track is not accessible', 404));
    const commentCollection = isFeedComment ? 'feedComments' : 'comments';
    const index = (track[commentCollection] || []).findIndex((comment) => comment.id === req.params.commentId && comment.userId === req.userId);
    if (index < 0) return next(new AppError('Comment not found', 404));
    const deletedIds = new Set([req.params.commentId]);
    let changed = true;
    while (changed) {
      changed = false;
      track[commentCollection].forEach((comment) => {
        if (comment.parentId && deletedIds.has(comment.parentId) && !deletedIds.has(comment.id)) {
          deletedIds.add(comment.id);
          changed = true;
        }
      });
    }
    track[commentCollection] = track[commentCollection].filter((comment) => !deletedIds.has(comment.id));
    await writeDB(db);
    res.json({ success: true });
  } catch (error) { next(error); }
};

const getTrackInsights = async (req, res, next) => {
  try {
    const db = ensureDBShape(await readDB());
    const userId = req.userId;

    const track = findAccessibleTrack(db, req.params.id, userId);
    if (!track) return next(new AppError('Track not found', 404));

    const sourceTrackId = track.sourceTrackId || track.sourceItemId || track.id;
    const sourceTrack = db.tracks.find((item) => item.id === sourceTrackId) || track;
    const ownerId = trackOwnerId(track) || track.userId;
    const sourceOwnerId = trackOwnerId(sourceTrack) || sourceTrack.userId;
    if (String(ownerId) !== String(userId) && String(sourceOwnerId) !== String(userId)) return next(new AppError('Only the project owner can view insights.', 403));
    const canonicalTrackId = (event) => event.sourceTrackId || (() => { const eventTrack = db.tracks.find((item) => item.id === event.trackId); return eventTrack?.sourceTrackId || eventTrack?.sourceItemId || event.trackId; })();
    const playEvents = db.playEvents.filter((event) => canonicalTrackId(event) === sourceTrackId);

    const listenerMap = new Map();
    playEvents.forEach((event) => {
      const key = event.userId || event.actorId || 'unknown';
      const listener = db.users.find((item) => item.id === key);
      const current = listenerMap.get(key) || {
        id: key,
        name: listener?.name || 'Unknown listener',
        avatarUrl: listener?.avatarUrl || null,
        plays: 0,
        lastListenedAt: event.playedAt || event.createdAt
      };
      current.plays += 1;
      const playedAt = event.playedAt || event.createdAt;
      if (new Date(playedAt) > new Date(current.lastListenedAt)) current.lastListenedAt = playedAt;
      listenerMap.set(key, current);
    });

    res.json({
      track: { id: track.id, title: track.title },
      totalPlays: playEvents.length,
      byListener: Array.from(listenerMap.values()).sort((a, b) => b.plays - a.plays)
    });
  } catch (error) {
    next(error);
  }
};

const recordListen = async (req, res, next) => {
  try {
    const db = ensureDBShape(await readDB());
    const track = db.tracks.find((item) => item.id === req.body?.trackId);
    if (!track) return next(new AppError('Track not found', 404));
    const project = db.projects.find((item) => item.id === (req.body?.projectId || track.projectId));
    if (!project) return next(new AppError('Project not found', 404));
    const sourceTrackId = track.sourceTrackId || track.sourceItemId;
    const sourceTrack = (sourceTrackId && db.tracks.find((item) => item.id === sourceTrackId)) || track;
    const sourceProject = db.projects.find((item) => item.id === sourceTrack.projectId) || project;
    const ownerId = track.sourceOwnerId || sourceTrack.sourceOwnerId || sourceProject.userId || project.userId;
    const playedAt = new Date().toISOString();
    db.playEvents.push({
      id: makeId(),
      trackId: track.id,
      sourceTrackId: track.sourceTrackId || track.sourceItemId || track.id,
      projectId: project.id,
      ownerId: project.userId,
      userId: req.userId,
      playedAt
    });
    notifyListen(db, {
      ownerId,
      actorId: req.userId,
      project: { id: sourceProject.id, name: sourceProject.title || sourceProject.name },
      track: { id: sourceTrack.id, title: sourceTrack.title || track.title }
    });
    await writeDB(db);
    res.status(201).json({ recorded: true, playedAt });
  } catch (error) { next(error); }
};

const getProjectInsights = async (req, res, next) => {
  try {
    const db = ensureDBShape(await readDB());
    const project = db.projects.find((item) => item.id === req.params.id);
    if (!project) return next(new AppError('Project not found', 404));
    if (project.userId !== req.userId) return next(new AppError('Only the project owner can view insights.', 403));
    const tracks = db.tracks.filter((item) => item.projectId === project.id);
    const trackIds = new Set(tracks.map((item) => item.id));
    const sourceTrackIds = new Set(tracks.map((item) => item.sourceTrackId || item.id));
    const canonicalTrackId = (event) => event.sourceTrackId || (() => { const eventTrack = db.tracks.find((item) => item.id === event.trackId); return eventTrack?.sourceTrackId || eventTrack?.sourceItemId || event.trackId; })();
    const events = db.playEvents.filter((event) => event.projectId === project.id || trackIds.has(event.trackId) || sourceTrackIds.has(canonicalTrackId(event)));
    const byTrack = tracks.map((track) => {
      const sourceId = track.sourceTrackId || track.id;
      return { id: track.id, title: track.title, plays: events.filter((event) => canonicalTrackId(event) === sourceId).length };
    }).sort((a, b) => b.plays - a.plays);
    const listenerMap = new Map();
    events.forEach((event) => {
      const key = event.userId || 'unknown';
      const listener = db.users.find((item) => item.id === key);
      const current = listenerMap.get(key) || { id: key, name: listener?.name || 'Unknown listener', avatarUrl: listener?.avatarUrl || null, plays: 0, lastListenedAt: event.playedAt };
      current.plays += 1;
      if (new Date(event.playedAt) > new Date(current.lastListenedAt)) current.lastListenedAt = event.playedAt;
      listenerMap.set(key, current);
    });
    res.json({ project: { id: project.id, name: project.title || project.name, coverArt: project.coverArt, ownerName: db.users.find((item) => item.id === project.userId)?.name || 'Unknown artist', trackCount: tracks.length }, totalPlays: events.length, byTrack, byListener: Array.from(listenerMap.values()).sort((a, b) => b.plays - a.plays) });
  } catch (error) { next(error); }
};

const replaceAudio = async (req, res, next) => {
  try {
    if (!req.file) return next(new AppError('No audio file uploaded', 400));
    const db = ensureDBShape(await readDB());
    const userId = req.userId;

    const trackIndex = db.tracks.findIndex((item) => item.id === req.params.id && (item.userId === userId || item.uploader?.id === userId));
    if (trackIndex === -1) {
      if (req.file) removeFileIfExists(req.file.path);
      return next(new AppError('Track not found', 404));
    }

    const track = db.tracks[trackIndex];
    track.versions ||= [];
    const previousFilename = track.filename;
    const previousVersionId = makeId();
    const previousUploadedAt = track.uploadedAt || new Date().toISOString();

    // New-format tracks already keep the active asset in versions[]. Legacy
    // tracks do not, so only add the current asset when it is not represented.
    const activeAlreadyStored = track.activeVersionId && track.versions.some((version) => version.id === track.activeVersionId);
    if ((track.filename || track.url) && !activeAlreadyStored) {
      track.versions.push({
        id: previousVersionId,
        filename: track.filename,
        url: track.url,
        mimeType: track.mimeType,
        size: track.size,
        publicId: track.publicId || null,
        resourceType: track.resourceType || 'video',
        format: track.format || null,
        duration: track.duration || 0,
        storageProvider: track.storageProvider || (track.publicId || track.url ? 'cloudinary' : 'local'),
        playbackStatus: track.url || track.filename ? 'ready' : 'failed',
        label: `Version ${track.versions.length + 1}`,
        uploadedAt: previousUploadedAt
      });
    }

    // Follow the same lifecycle as the normal upload: finish Cloudinary
    // persistence before returning the replacement to the client. Returning a
    // local processing URL here caused the player to race the background job.
    const storedFile = storeTrackLocally(req.file, userId);

    let media = {
      filename: storedFile.filename,
      url: storedFile.url,
      publicId: null,
      resourceType: 'video',
      format: path.extname(req.file.originalname).slice(1).toLowerCase() || null,
      duration: 0,
      size: req.file.size,
      storageProvider: 'local',
      playbackStatus: 'ready'
    };
    if (hasCloudinaryConfig) {
      try {
        const uploadResult = await cloudinary.uploader.upload_large(storedFile.path, {
          resource_type: 'video',
          folder: 'raremotionhub/tracks'
        });
        media = {
          filename: null,
          url: uploadResult.secure_url,
          publicId: uploadResult.public_id,
          resourceType: uploadResult.resource_type || 'video',
          format: uploadResult.format || media.format,
          duration: Number(uploadResult.duration) || 0,
          size: Number(uploadResult.bytes) || media.size,
          storageProvider: 'cloudinary',
          playbackStatus: 'ready'
        };
        removeFileIfExists(storedFile.path);
      } catch (uploadError) {
        // Keep the local file as a fallback only when Cloudinary is unavailable.
        // It remains playable for this process, and the error is visible in logs.
        console.error('Replacement Cloudinary upload failed; keeping local media:', uploadError.message);
      }
    }

    const nextVersionId = makeId();
    track.filename = media.filename;
    track.url = media.url;
    track.publicId = media.publicId;
    track.resourceType = media.resourceType;
    track.format = media.format;
    track.duration = media.duration;
    track.storageProvider = media.storageProvider;
    track.playbackStatus = media.playbackStatus;
    track.activeVersionId = nextVersionId;
    track.mimeType = req.file.mimetype;
    track.size = req.file.size;
    track.uploadedAt = new Date().toISOString();
    track.versions.push({ id: nextVersionId, filename: media.filename, url: media.url, publicId: media.publicId, mimeType: req.file.mimetype, size: media.size, duration: media.duration, label: `Version ${track.versions.length + 1}`, uploadedAt: track.uploadedAt, resourceType: media.resourceType, format: media.format, storageProvider: media.storageProvider, playbackStatus: media.playbackStatus });
    db.tracks[trackIndex] = track;
    await writeDB(db);
    invalidateCache(`workspace:${userId}`);
    if (track.projectId) invalidateCache(`project:${track.projectId}:${userId}`);
    res.json({ track: normalizeTrack(track) });
  } catch (error) {
    next(error);
  }
};

const switchVersion = async (req, res, next) => {
  try {
    const db = ensureDBShape(await readDB());
    const userId = req.userId;
    const { versionId, versionIndex } = req.body;
    if (!versionId && versionIndex === undefined) return next(new AppError('Version ID is required.', 400));

    const trackIndex = db.tracks.findIndex((item) => item.id === req.params.id && (item.userId === userId || item.uploader?.id === userId));
    if (trackIndex === -1) return next(new AppError('Track not found', 404));

    const track = db.tracks[trackIndex];
    track.versions ||= [];
    let selectedIndex = track.versions.findIndex((version) => String(version.id) === String(versionId));
    if (selectedIndex === -1 && Number.isInteger(Number(versionIndex))) selectedIndex = Number(versionIndex);
    if (selectedIndex < 0 || selectedIndex >= track.versions.length) return next(new AppError('Version not found', 404));

    const selectedVersion = track.versions[selectedIndex];
    if (selectedVersion.playbackStatus === 'processing') return next(new AppError('Version is still processing.', 409));
    if (selectedVersion.playbackStatus === 'failed') return next(new AppError('Version media is unavailable.', 409));
    track.activeVersionId = selectedVersion.id;
    track.filename = selectedVersion.filename;
    track.url = selectedVersion.url || (selectedVersion.filename ? `${BASE_URL}/api/media/tracks/${track.id}/versions/${selectedVersion.id}` : track.url);
    track.mimeType = selectedVersion.mimeType;
    track.size = selectedVersion.size;
    track.publicId = selectedVersion.publicId || null;
    track.resourceType = selectedVersion.resourceType || 'video';
    track.format = selectedVersion.format || null;
    track.duration = selectedVersion.duration || 0;
    track.storageProvider = selectedVersion.storageProvider || (selectedVersion.url ? 'cloudinary' : 'local');
    track.playbackStatus = selectedVersion.playbackStatus || 'ready';
    track.uploadedAt = selectedVersion.uploadedAt || track.uploadedAt;
    db.tracks[trackIndex] = track;
    await writeDB(db);
    invalidateCache(`workspace:${userId}`);
    if (track.projectId) invalidateCache(`project:${track.projectId}:${userId}`);
    res.json({ track: normalizeTrack(track) });
  } catch (error) {
    next(error);
  }
};

const deleteVersion = async (req, res, next) => {
  try {
    const db = ensureDBShape(await readDB());
    const userId = req.userId;

    const trackIndex = db.tracks.findIndex((item) => item.id === req.params.id && (item.userId === userId || item.uploader?.id === userId));
    if (trackIndex === -1) return next(new AppError('Track not found', 404));

    const track = db.tracks[trackIndex];
    track.versions ||= [];
    if (track.activeVersionId === req.params.versionId) return next(new AppError('The active version cannot be deleted. Switch versions first.', 409));
    const versionIndex = track.versions.findIndex((version) => version.id === req.params.versionId);
    if (versionIndex === -1) return next(new AppError('Version not found', 404));

    const [removed] = track.versions.splice(versionIndex, 1);
    removeFileIfExists(removed.filename ? path.join(uploadDir, trackOwnerId(track), removed.filename) : null);
    if (removed.publicId) cloudinary.uploader.destroy(removed.publicId, { resource_type: removed.resourceType || 'video' }).catch(console.error);
    db.tracks[trackIndex] = track;
    await writeDB(db);
    invalidateCache(`workspace:${userId}`);
    if (track.projectId) invalidateCache(`project:${track.projectId}:${userId}`);
    res.json({ track: normalizeTrack(track) });
  } catch (error) {
    next(error);
  }
};

const updateVersionLabel = async (req, res, next) => {
  try {
    const db = ensureDBShape(await readDB());
    const userId = req.userId;
    const { label } = req.body;
    if (!label?.toString().trim()) return next(new AppError('Version label is required.', 400));

    const trackIndex = db.tracks.findIndex((item) => item.id === req.params.id && (item.userId === userId || item.uploader?.id === userId));
    if (trackIndex === -1) return next(new AppError('Track not found', 404));

    const track = db.tracks[trackIndex];
    track.versions ||= [];
    const version = track.versions.find((item) => item.id === req.params.versionId);
    if (!version) return next(new AppError('Version not found', 404));

    version.label = label.toString().trim();
    await writeDB(db);
    invalidateCache(`workspace:${userId}`);
    if (track.projectId) invalidateCache(`project:${track.projectId}:${userId}`);
    res.json({ track: normalizeTrack(track) });
  } catch (error) {
    next(error);
  }
};

const createNoteMemo = async (req, res, next) => {
  try {
    if (!req.file) return next(new AppError('No voice memo uploaded', 400));
    const db = ensureDBShape(await readDB());
    const userId = req.userId;

    const trackIndex = db.tracks.findIndex((item) => item.id?.toString() === req.params.id?.toString());
    const track = trackIndex === -1 ? null : findAccessibleTrack(db, req.params.id, userId);
    if (!track) {
      if (req.file) removeFileIfExists(req.file.path);
      return next(new AppError('Track not found', 404));
    }

    const storedMemo = await storeMemoFile(req.file, userId, track.id);

    track.noteMemos ||= [];
    const memo = {
      id: makeId(),
      filename: storedMemo.filename,
      url: storedMemo.url,
      mimeType: req.file.mimetype,
      size: req.file.size,
      uploadedAt: new Date().toISOString()
    };
    track.noteMemos.push(memo);
    db.tracks[trackIndex] = track;
    await writeDB(db);
    invalidateCache(`workspace:${userId}`);
    if (track.projectId) invalidateCache(`project:${track.projectId}:${userId}`);
    res.json({ track: normalizeTrack(track), memo });
  } catch (error) {
    next(error);
  }
};

const deleteNoteMemo = async (req, res, next) => {
  try {
    const db = ensureDBShape(await readDB());
    const userId = req.userId;

    const trackIndex = db.tracks.findIndex((item) => item.id?.toString() === req.params.id?.toString());
    const track = trackIndex === -1 ? null : findAccessibleTrack(db, req.params.id, userId);
    if (!track) return next(new AppError('Track not found', 404));

    track.noteMemos ||= [];
    const memo = track.noteMemos.find((item) => item.id === req.params.memoId);
    if (!memo) return next(new AppError('Voice memo not found', 404));

    if (memo.filename) {
      removeFileIfExists(path.join(noteMemoDir(track), memo.filename));
    } else if (memo.url) {
      const publicId = memo.url.split('/').pop().split('.')[0];
      cloudinary.uploader.destroy(`raremotionhub/memos/${publicId}`, { resource_type: 'video' }).catch(console.error);
    }

    track.noteMemos = track.noteMemos.filter((item) => item.id !== req.params.memoId);
    db.tracks[trackIndex] = track;
    await writeDB(db);
    invalidateCache(`workspace:${userId}`);
    if (track.projectId) invalidateCache(`project:${track.projectId}:${userId}`);
    res.json({ track: normalizeTrack(track) });
  } catch (error) {
    next(error);
  }
};

const splitStems = async (req, res, next) => {
  try {
    const db = ensureDBShape(await readDB());
    const userId = req.userId;

    const track = findAccessibleTrack(db, req.params.id, userId);
    if (!track) return next(new AppError('Track not found', 404));

    const jobId = makeId();
    const outputRoot = path.join(stemsDir, userId, track.id, jobId);
    fs.mkdirSync(outputRoot, { recursive: true });

    const isCloudinary = !track.filename && Boolean(track.url);
    let sourcePath = track.filename ? trackMediaPath(track) : null;
    
    if (!isCloudinary && (!sourcePath || !fs.existsSync(sourcePath))) {
      return next(new AppError('Track audio file is missing on the server. Try re-uploading this track.', 404));
    }
    if (!isCloudinary && !sourcePath) {
      return next(new AppError('Track has no playable media source.', 422));
    }

    stemJobs[jobId] = { progress: 5, done: false, error: null, stems: null };
    res.json({ jobId });

    (async () => {
      let simulatedProgress = 25;
      const progressTimer = setInterval(() => {
        if (stemJobs[jobId] && !stemJobs[jobId].done && !stemJobs[jobId].error) {
          const remaining = 88 - simulatedProgress;
          const step = Math.max(1, Math.floor(remaining * 0.12));
          simulatedProgress = Math.min(88, simulatedProgress + step);
          stemJobs[jobId].progress = simulatedProgress;
        } else {
          clearInterval(progressTimer);
        }
      }, 2000);

      try {
        stemJobs[jobId].progress = 10;
        if (isCloudinary) {
          sourcePath = path.join(outputRoot, 'downloaded_track.mp3');
          await downloadFile(track.url, sourcePath);
        }

        let inputPath = sourcePath;
        const ext = path.extname(sourcePath).toLowerCase();
        if (ext !== '.wav') {
          const tempWav = path.join(outputRoot, 'input.wav');
          await convertToWav(sourcePath, tempWav);
          inputPath = tempWav;
        }

        stemJobs[jobId].progress = 25;
        await runDemucs(inputPath, outputRoot);
        clearInterval(progressTimer);
        stemJobs[jobId].progress = 90;

        const demucsOutputDir = findStemOutputDir(outputRoot);
        if (!demucsOutputDir) throw new Error('Stem output not found after Demucs processing.');

        const stems = await Promise.all(['drums', 'bass', 'other', 'vocals'].map(async (stem) => {
          const sourceFile = fs.readdirSync(demucsOutputDir).find((file) => file.startsWith(stem));
          if (!sourceFile) return null;
          
          const uploadResult = await cloudinary.uploader.upload_large(path.join(demucsOutputDir, sourceFile), {
            folder: `raremotionhub/stems/${track.id}`,
            resource_type: 'video',
            public_id: `${stem}-${jobId}`
          });

          return {
            name: stem,
            filename: null,
            url: uploadResult.secure_url
          };
        }));

        const completedStems = stems.filter(Boolean);
        const stemTracks = completedStems.map((stem) => ({
          id: makeId(),
          userId,
          projectId: track.projectId || null,
          title: `${track.title} - ${stem.name}`,
          artist: track.artist || '',
          producer: track.producer || '',
          filename: null,
          mimeType: 'audio/wav',
          size: 0,
          url: stem.url,
          uploader: track.uploader,
          uploadedAt: new Date().toISOString(),
          isStem: true,
          stemOf: track.id,
          stemType: stem.name
        }));
        const latestDb = ensureDBShape(await readDB());
        const originalIndex = latestDb.tracks.findIndex((item) => item.id === track.id);
        if (originalIndex !== -1) {
          latestDb.tracks[originalIndex] = {
            ...latestDb.tracks[originalIndex],
            stems: completedStems.map((stem) => ({ name: stem.name, url: stem.url, filename: null }))
          };
          latestDb.tracks.push(...stemTracks);
          await writeDB(latestDb);
          invalidateCache(`workspace:${userId}`);
          if (track.projectId) invalidateCache(`project:${track.projectId}:${userId}`);
        }
        stemJobs[jobId].stems = completedStems;
        stemJobs[jobId].trackIds = stemTracks.map((stem) => stem.id);
        stemJobs[jobId].done = true;
        stemJobs[jobId].progress = 100;
        removeDirIfExists(outputRoot);
        setTimeout(() => delete stemJobs[jobId], 120000);
      } catch (err) {
        clearInterval(progressTimer);
        console.error('Stem split failed:', err);
        stemJobs[jobId].error = err.message || 'Stem split failed';
        removeDirIfExists(outputRoot);
        setTimeout(() => delete stemJobs[jobId], 120000);
      }
    })();
  } catch (error) {
    next(error);
  }
};

const getStemStatus = async (req, res, next) => {
  try {
    const { jobId } = req.params;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');

    const sendEvent = (data) => {
      try { res.write(`data: ${JSON.stringify(data)}\n\n`); } catch {}
    };

    sendEvent({ progress: 5 });

    const job = stemJobs[jobId];
    if (!job) {
      sendEvent({ error: 'Job not found or already expired.' });
      return res.end();
    }

    const timer = setInterval(() => {
      if (stemJobs[jobId]) {
        sendEvent({
          progress: stemJobs[jobId].progress,
          done: stemJobs[jobId].done,
          stems: stemJobs[jobId].stems,
          error: stemJobs[jobId].error
        });
        if (stemJobs[jobId].done || stemJobs[jobId].error) {
          clearInterval(timer);
          res.end();
        }
      } else {
        clearInterval(timer);
        res.end();
      }
    }, 1000);

    req.on('close', () => clearInterval(timer));
  } catch (error) {
    next(error);
  }
};

const convertVideo = async (req, res, next) => {
  try {
    if (!req.file) return next(new AppError('No video file uploaded', 400));
    const userId = req.userId;
    const db = ensureDBShape(await readDB());
    const uploader = db.users.find(u => u.id === userId);
    if (!uploader) {
      removeFileIfExists(req.file.path);
      return next(new AppError('Unauthorized user.', 401));
    }

    const outputFormat = ['mp3', 'wav', 'm4a'].includes(String(req.body.format || '').toLowerCase())
      ? String(req.body.format).toLowerCase()
      : 'mp3';
    const originalNameNoExt = path.basename(req.file.originalname, path.extname(req.file.originalname));
    const newFilename = Date.now() + '-' + Math.round(Math.random() * 1e9) + `.${outputFormat}`;
    const userDir = path.join(uploadDir, userId);
    fs.mkdirSync(userDir, { recursive: true });
    const outputPath = path.join(userDir, newFilename);
    const jobId = makeId();
    conversionJobs[jobId] = { progress: 0, done: false, error: null };
    res.json({ jobId });

    const { ffmpeg } = require('../services/audio.service');
    const conversion = ffmpeg(req.file.path).noVideo().audioFrequency(44100);
    if (outputFormat === 'mp3') conversion.audioCodec('libmp3lame').audioBitrate('192k');
    if (outputFormat === 'wav') conversion.audioCodec('pcm_s16le');
    if (outputFormat === 'm4a') conversion.audioCodec('aac').audioBitrate('192k');
    conversion
      .on('progress', (progress) => {
        if (progress.percent && conversionJobs[jobId]) {
          conversionJobs[jobId].progress = Math.round(progress.percent);
        }
      })
      .on('end', async () => {
        try {
        const currentDb = ensureDBShape(await readDB());
        const projectId = makeId();
        const newProject = {
          id: projectId,
          name: originalNameNoExt,
          title: originalNameNoExt,
          artist: uploader.name,
          userId,
          folderId: null,
          coverArt: null,
          createdAt: new Date().toISOString()
        };
        currentDb.projects.push(newProject);

        const trackId = makeId();
        const newTrack = {
          id: trackId,
          userId,
          projectId: projectId,
          title: originalNameNoExt,
          artist: uploader.name,
          producer: '',
          filename: null,
          mimeType: outputFormat === 'wav' ? 'audio/wav' : outputFormat === 'm4a' ? 'audio/mp4' : 'audio/mpeg',
          size: fs.statSync(outputPath).size,
          url: '',
          uploader: { id: uploader.id, name: uploader.name },
          uploadedAt: new Date().toISOString()
        };
        
        const storedFile = await storeTrackFile({
          path: outputPath,
          filename: newFilename,
          originalname: newFilename,
          mimetype: outputFormat === 'wav' ? 'audio/wav' : outputFormat === 'm4a' ? 'audio/mp4' : 'audio/mpeg'
        }, userId);
        newTrack.filename = storedFile.filename;
        newTrack.url = storedFile.url;
        removeFileIfExists(req.file.path);

        currentDb.tracks.push(newTrack);
        await writeDB(currentDb);
        invalidateCache(`workspace:${userId}`);
        
        if (conversionJobs[jobId]) {
          conversionJobs[jobId].done = true;
          conversionJobs[jobId].project = newProject;
          conversionJobs[jobId].track = newTrack;
          setTimeout(() => delete conversionJobs[jobId], 60000);
        }
        } catch (err) {
          console.error('Conversion finalization failed:', err);
          removeFileIfExists(req.file.path);
          removeFileIfExists(outputPath);
          if (conversionJobs[jobId]) {
            conversionJobs[jobId].error = err.message || 'Conversion finalization failed';
            setTimeout(() => delete conversionJobs[jobId], 60000);
          }
        }
      })
      .on('error', (err) => {
        console.error('ffmpeg error:', err);
        removeFileIfExists(req.file.path);
        removeFileIfExists(outputPath);
        if (conversionJobs[jobId]) {
          conversionJobs[jobId].error = 'Conversion failed';
          setTimeout(() => delete conversionJobs[jobId], 60000);
        }
      })
      .save(outputPath);
  } catch (error) {
    next(error);
  }
};

const getConvertStatus = async (req, res, next) => {
  try {
    const { jobId } = req.params;
    if (req.query.poll === '1') {
      const job = conversionJobs[jobId];
      if (!job) return res.status(404).json({ error: 'Job not found or already expired.' });
      return res.json({ progress: job.progress, done: job.done, project: job.project, track: job.track, error: job.error });
    }
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    const sendEvent = (data) => {
      try { res.write(`data: ${JSON.stringify(data)}\n\n`); } catch {}
    };

    const job = conversionJobs[jobId];
    if (!job) {
      sendEvent({ error: 'Job not found' });
      return res.end();
    }

    const timer = setInterval(() => {
      if (conversionJobs[jobId]) {
        sendEvent({
          progress: conversionJobs[jobId].progress,
          done: conversionJobs[jobId].done,
          project: conversionJobs[jobId].project,
          error: conversionJobs[jobId].error
        });
        if (conversionJobs[jobId].done || conversionJobs[jobId].error) {
          clearInterval(timer);
          res.end();
        }
      } else {
        clearInterval(timer);
        res.end();
      }
    }, 1000);

    req.on('close', () => clearInterval(timer));
  } catch (error) {
    next(error);
  }
};

module.exports = {
  uploadTrackController,
  getTrackUploadSignature,
  createCloudinaryTrack,
  createCloudinaryVersion,
  deleteTrack,
  patchTrack,
  publishTrack,
  getFeed,
  deleteFeed,
  toggleFeedLike,
  toggleFeedSave,
  toggleFeedRepost,
  getTrackComments,
  addFeedComment,
  deleteFeedComment,
  toggleCommentLike,
  getTrackInsights,
  recordListen,
  getProjectInsights,
  replaceAudio,
  switchVersion,
  deleteVersion,
  updateVersionLabel,
  createNoteMemo,
  deleteNoteMemo,
  splitStems,
  getStemStatus,
  convertVideo,
  getConvertStatus
};
