const express = require('express');
const {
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
} = require('../controllers/track.controller');
const { requireUserId } = require('../middlewares/auth.middleware');
const { uploadTrack, uploadNoteMemo } = require('../middlewares/upload.middleware');

const router = express.Router();

// Track operations
router.post('/upload', requireUserId, uploadTrack.single('track'), uploadTrackController);
router.get('/upload/signature', requireUserId, getTrackUploadSignature);
router.post('/upload/cloudinary', requireUserId, createCloudinaryTrack);
router.post('/tracks/:id/versions/cloudinary', requireUserId, createCloudinaryVersion);
router.delete('/tracks/:id', requireUserId, deleteTrack);
router.patch('/tracks/:id', requireUserId, patchTrack);
router.patch('/tracks/:id/publish', requireUserId, publishTrack);
router.get('/feed', requireUserId, getFeed);
router.delete('/feed/tracks/:id', requireUserId, deleteFeed);
router.post('/feed/tracks/:id/like', requireUserId, toggleFeedLike);
router.post('/feed/tracks/:id/save', requireUserId, toggleFeedSave);
router.post('/feed/tracks/:id/repost', requireUserId, toggleFeedRepost);
router.get('/tracks/:id/comments', requireUserId, getTrackComments);
router.post('/feed/tracks/:id/comments', requireUserId, addFeedComment);
router.post('/tracks/:id/comments', requireUserId, addFeedComment);
router.delete('/feed/tracks/:id/comments/:commentId', requireUserId, deleteFeedComment);
router.delete('/tracks/:id/comments/:commentId', requireUserId, deleteFeedComment);
router.post('/feed/tracks/:id/comments/:commentId/like', requireUserId, toggleCommentLike);
router.post('/tracks/:id/comments/:commentId/like', requireUserId, toggleCommentLike);
router.get('/tracks/:id/insights', requireUserId, getTrackInsights);
router.post('/listen', requireUserId, recordListen);
router.get('/projects/:id/insights', requireUserId, getProjectInsights);
router.post('/tracks/:id/replace-audio', requireUserId, uploadTrack.single('track'), replaceAudio);

// Versions
router.patch('/tracks/:id/switch-version', requireUserId, switchVersion);
router.patch('/tracks/:id/versions/:versionId', requireUserId, updateVersionLabel);
router.delete('/tracks/:id/versions/:versionId', requireUserId, deleteVersion);

// Note memos
router.post('/tracks/:id/note-memos', requireUserId, uploadNoteMemo.single('memo'), createNoteMemo);
router.delete('/tracks/:id/note-memos/:memoId', requireUserId, deleteNoteMemo);

// Stems
router.post('/tracks/:id/split-stems', requireUserId, splitStems);
router.get('/tracks/:id/split-stems/status/:jobId', getStemStatus);

// Video conversions
router.post('/convert', requireUserId, uploadTrack.single('video'), convertVideo);
router.get('/convert/status/:jobId', getConvertStatus);

module.exports = router;
