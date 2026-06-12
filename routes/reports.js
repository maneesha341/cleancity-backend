const express  = require('express');
const router   = express.Router();
const Report   = require('../models/Report');
const User     = require('../models/User');
const https    = require('https');
const { protect, adminOnly } = require('../middleware/auth');
const { sendEmail, emailTemplates } = require('../config/email');

let upload     = null;
let cloudinary = null;

if (process.env.CLOUDINARY_CLOUD_NAME) {
  try {
    const c    = require('../config/cloudinary');
    upload     = c.upload;
    cloudinary = c.cloudinary;
  } catch (e) { console.log('Cloudinary not configured'); }
}

const photoMiddleware = (req, res, next) => {
  if (upload) return upload.single('photo')(req, res, next);
  next();
};

// Helper — convert address to lat/lng using Google Geocoding API
const geocodeAddress = (address) => {
  return new Promise((resolve) => {
    const key = process.env.REACT_APP_GOOGLE_MAPS_KEY;
    if (!key) return resolve({ lat: null, lng: null });
    const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(address)}&key=${key}`;
    https.get(url, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (json.results && json.results[0]) {
            const loc = json.results[0].geometry.location;
            resolve({ lat: loc.lat, lng: loc.lng });
          } else {
            resolve({ lat: null, lng: null });
          }
        } catch { resolve({ lat: null, lng: null }); }
      });
    }).on('error', () => resolve({ lat: null, lng: null }));
  });
};

// GET /api/reports
router.get('/', protect, async (req, res) => {
  try {
    let query = {};
    if (req.user.role === 'citizen') query = { citizen: req.user._id };
    if (req.user.role === 'driver')  query = { assignedDriver: req.user._id };
    const reports = await Report.find(query)
      .populate('citizen', 'name email')
      .populate('assignedDriver', 'name email')
      .sort({ createdAt: -1 });
    res.json(reports);
  } catch (err) { res.status(500).json({ message: err.message }); }
});

// GET /api/reports/map — all reports with coordinates for map (admin)
router.get('/map', protect, async (req, res) => {
  try {
    const reports = await Report.find({
      'location.coordinates.lat': { $ne: null }
    })
      .populate('citizen', 'name')
      .select('title status wasteType location createdAt citizen')
      .sort({ createdAt: -1 });
    res.json(reports);
  } catch (err) { res.status(500).json({ message: err.message }); }
});

// POST /api/reports
router.post('/', protect, photoMiddleware, async (req, res) => {
  try {
    const { title, description, address, wasteType, lat, lng } = req.body;
    if (!title || !address)
      return res.status(400).json({ message: 'Title and address are required' });

    // Use provided coordinates OR try to match from address
    let coordinates = { lat: null, lng: null };

    if (lat && lng) {
      // GPS coordinates from frontend
      coordinates = { lat: parseFloat(lat), lng: parseFloat(lng) };
    } else {
      // Try to match city name from address
      const cityCoords = {
        'visakhapatnam': { lat: 17.6868, lng: 83.2185 },
        'vizag':         { lat: 17.6868, lng: 83.2185 },
        'nandyal':       { lat: 15.4786, lng: 78.4836 },
        'kurnool':       { lat: 15.8281, lng: 78.0373 },
        'kommadi':       { lat: 17.7837, lng: 83.3784 },
        'madhurawada':   { lat: 17.7726, lng: 83.3460 },
        'steel plant':   { lat: 17.6941, lng: 83.2281 },
        'hyderabad':     { lat: 17.3850, lng: 78.4867 },
        'tirupati':      { lat: 13.6288, lng: 79.4192 },
        'vijayawada':    { lat: 16.5062, lng: 80.6480 },
        'guntur':        { lat: 16.3067, lng: 80.4365 },
      };
      const lower = address.toLowerCase();
      for (const [city, coords] of Object.entries(cityCoords)) {
        if (lower.includes(city)) {
          const offset = () => (Math.random() - 0.5) * 0.02;
          coordinates = {
            lat: coords.lat + offset(),
            lng: coords.lng + offset()
          };
          break;
        }
      }
    }

    const report = await Report.create({
      citizen:     req.user._id,
      title,
      description: description || '',
      location:    { address, coordinates },
      wasteType:   wasteType || 'general',
      photo: req.file
        ? { url: req.file.path, publicId: req.file.filename }
        : { url: null, publicId: null }
    });

    await User.findByIdAndUpdate(req.user._id, { $inc: { points: 10 } });

    const io = req.app.get('io');
    const admins = await User.find({ role: 'admin' });
    admins.forEach(admin => {
      io.to(admin._id.toString()).emit('newReport', {
        message: `New report: "${title}" by ${req.user.name}`,
        report
      });
    });

    const template = emailTemplates.reportSubmitted(req.user.name, title);
    await sendEmail({ to: req.user.email, ...template });

    res.status(201).json(report);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: err.message });
  }
});

// PATCH /api/reports/:id/status
router.patch('/:id/status', protect, async (req, res) => {
  try {
    const report = await Report.findByIdAndUpdate(
      req.params.id,
      { status: req.body.status, assignedDriver: req.body.assignedDriver },
      { new: true }
    ).populate('citizen', 'name email')
     .populate('assignedDriver', 'name email');

    if (!report) return res.status(404).json({ message: 'Report not found' });

    const io = req.app.get('io');

    if (report.citizen) {
      io.to(report.citizen._id.toString()).emit('statusUpdate', {
        message: `Your report "${report.title}" is now ${report.status}`,
        status:  report.status,
        report
      });
    }

    if (req.body.status === 'assigned' && report.assignedDriver) {
      const citizenTemplate = emailTemplates.reportAssigned(
        report.citizen.name, report.title, report.assignedDriver.name
      );
      await sendEmail({ to: report.citizen.email, ...citizenTemplate });

      const driverTemplate = emailTemplates.driverAssigned(
        report.assignedDriver.name, report.title, report.location.address
      );
      await sendEmail({ to: report.assignedDriver.email, ...driverTemplate });

      io.to(report.assignedDriver._id.toString()).emit('newTask', {
        message: `New task assigned: "${report.title}"`,
        report
      });
    }

    if (req.body.status === 'collected' && report.citizen) {
      const template = emailTemplates.reportCollected(
        report.citizen.name, report.title
      );
      await sendEmail({ to: report.citizen.email, ...template });
    }

    res.json(report);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: err.message });
  }
});

// DELETE /api/reports/:id
router.delete('/:id', protect, adminOnly, async (req, res) => {
  try {
    const report = await Report.findById(req.params.id);
    if (!report) return res.status(404).json({ message: 'Not found' });
    if (cloudinary && report.photo?.publicId) {
      await cloudinary.uploader.destroy(report.photo.publicId);
    }
    await Report.findByIdAndDelete(req.params.id);
    res.json({ message: 'Report removed' });
  } catch (err) { res.status(500).json({ message: err.message }); }
});

module.exports = router;