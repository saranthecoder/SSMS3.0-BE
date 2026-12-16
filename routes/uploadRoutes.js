const express = require('express');
const os = require('os');
const path = require('path');
const fs = require('fs/promises');
const multer = require('multer');
const cloudinary = require('cloudinary').v2;
const Upload = require('../models/Upload');

const router = express.Router();

// Disk-backed temp upload storage so file payloads do not spike Node RSS in 512 MB containers
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, os.tmpdir()),
  filename: (req, file, cb) => {
    const safeName = String(file.originalname || 'upload').replace(/[^a-zA-Z0-9.-]/g, '_');
    cb(null, `ssms_${Date.now()}_${Math.round(Math.random() * 1e9)}_${safeName}`);
  }
});
const upload = multer({
  storage,
  limits: {
    fileSize: 25 * 1024 * 1024, // 25MB limit
    files: 1
  }
});

// Configure Cloudinary if environment variables are provided
const isCloudinaryConfigured = () => {
  return Boolean(
    process.env.CLOUDINARY_CLOUD_NAME && 
    process.env.CLOUDINARY_API_KEY && 
    process.env.CLOUDINARY_API_SECRET
  );
};

if (isCloudinaryConfigured()) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET
  });
}

// @desc    Upload file to Cloudinary (with custom domain URL mapping)
// @route   POST /api/upload
// @access  Private
router.post('/', upload.single('file'), async (req, res) => {
  const tempPath = req.file?.path;
  try {
    if (!req.file) {
      return res.status(400).json({ message: 'No file uploaded' });
    }

    // Sanitize filename to prevent security issues
    const safeFilename = req.file.originalname.replace(/[^a-zA-Z0-9.-]/g, '_');
    const uniqueFilename = `${Date.now()}-${Math.round(Math.random() * 1E9)}-${safeFilename}`;

    let uploadItem;

    if (isCloudinaryConfigured()) {
      // Stream directly from temp disk file to Cloudinary without buffering entire file in V8/Node RSS
      const cldResult = await cloudinary.uploader.upload(tempPath, {
        folder: 'ssms_uploads',
        resource_type: 'auto',
        public_id: uniqueFilename.split('.')[0]
      });

      uploadItem = new Upload({
        filename: uniqueFilename,
        contentType: req.file.mimetype,
        data: null,
        cloudinaryUrl: cldResult.secure_url,
        cloudinaryPublicId: cldResult.public_id,
        storageType: 'cloudinary'
      });
      await uploadItem.save();
      console.log(`[Cloudinary Upload] Stored file ${uniqueFilename} on Cloudinary (${cldResult.secure_url})`);
    } else {
      // Fallback: Save to MongoDB only if Cloudinary is unavailable (capped under 15MB to stay below Mongo 16MB BSON limit)
      if (req.file.size > 15 * 1024 * 1024) {
        return res.status(413).json({ message: 'File too large for database fallback storage (max 15MB).' });
      }
      const fileBuffer = await fs.readFile(tempPath);
      uploadItem = new Upload({
        filename: uniqueFilename,
        contentType: req.file.mimetype,
        data: fileBuffer,
        storageType: 'mongodb'
      });
      await uploadItem.save();
      console.log(`[MongoDB Upload Fallback] Stored file ${uniqueFilename} in MongoDB`);
    }

    // Generate custom URL for frontend using YOUR DOMAIN (not cloudinary.com in address bar)
    const fileUrl = `/uploads/${uniqueFilename}`;
    res.status(201).json({ url: fileUrl, filename: uniqueFilename, storage: uploadItem.storageType });
  } catch (error) {
    console.error('File upload error:', error);
    res.status(500).json({ message: error.message || 'File upload failed' });
  } finally {
    if (tempPath) {
      fs.unlink(tempPath).catch(() => {});
    }
  }
});

module.exports = router;
