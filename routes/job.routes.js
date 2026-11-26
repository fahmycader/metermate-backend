const express = require('express');
const router = express.Router();
const multer = require('multer');
const XLSX = require('xlsx');
const axios = require('axios');
const mongoose = require('mongoose');
const Job = require('../models/job.model');
const House = require('../models/house.model');
const User = require('../models/user.model');
const MeterReading = require('../models/meterReading.model');
const { normalizePinnedLocation } = require('../utils/locationUtils');
const { uniquePhotoUrls } = require('../utils/photoUtils');
const { createCompletedReadingsCsv } = require('../utils/completedReadingsCsv');
const { protect } = require('../middleware/auth');

async function savePinnedLocationForFutureJobs(job, pinnedLocation) {
  const houseFilter = job.house
    ? { _id: job.house }
    : job.address?.street && job.address?.postcode
      ? {
          address: job.address.street.trim(),
          postcode: job.address.postcode.trim().toUpperCase(),
        }
      : null;

  if (!houseFilter) {
    return 'The pin was saved to this job only because no linked house was available for future visits.';
  }

  const house = await House.findOneAndUpdate(
    houseFilter,
    { $set: { meterLocation: pinnedLocation } },
    { new: true, runValidators: true },
  );
  return house
    ? null
    : 'The pin was saved to this job, but its linked house could not be found for future visits.';
}

// Helper function to generate next JobID (000001, 000002, etc.)
async function generateNextJobId() {
  try {
    // Find the highest jobId number by converting to number for proper sorting
    const lastJob = await Job.findOne({ 
      jobId: { $exists: true, $ne: null, $regex: /^\d+$/ } 
    })
      .select('jobId')
      .lean();
    
    if (!lastJob || !lastJob.jobId) {
      return '000001';
    }
    
    // Extract number from jobId (e.g., "000001" -> 1)
    const lastNumber = parseInt(lastJob.jobId, 10);
    
    // Check if it's a valid number
    if (isNaN(lastNumber)) {
      return '000001';
    }
    
    const nextNumber = lastNumber + 1;
    
    // Format as 6-digit string with leading zeros
    return nextNumber.toString().padStart(6, '0');
  } catch (error) {
    console.error('Error generating JobID:', error);
    // Fallback: use timestamp-based ID if there's an error
    const timestamp = Date.now().toString().slice(-6);
    return timestamp.padStart(6, '0');
  }
}

// Helper function to generate multiple JobIDs in sequence (for bulk operations)
async function generateJobIds(count) {
  try {
    if (!count || count <= 0) {
      throw new Error('Count must be greater than 0');
    }
    
    // Get the last JobID - find all jobs with numeric jobIds and get the max
    const jobsWithIds = await Job.find({ 
      jobId: { $exists: true, $ne: null, $regex: /^\d+$/ } 
    })
      .select('jobId')
      .lean();
    
    let startNumber = 1;
    if (jobsWithIds && jobsWithIds.length > 0) {
      // Find the maximum numeric jobId
      const numbers = jobsWithIds
        .map(job => parseInt(job.jobId, 10))
        .filter(num => !isNaN(num));
      
      if (numbers.length > 0) {
        startNumber = Math.max(...numbers) + 1;
      }
    }
    
    // Generate sequential JobIDs
    const jobIds = [];
    for (let i = 0; i < count; i++) {
      const jobId = (startNumber + i).toString().padStart(6, '0');
      jobIds.push(jobId);
    }
    
    console.log(`Generated ${count} JobIDs starting from ${jobIds[0]}`);
    return jobIds;
  } catch (error) {
    console.error('Error generating JobIDs:', error);
    // Fallback: generate based on timestamp
    const timestamp = Date.now();
    const jobIds = [];
    for (let i = 0; i < count; i++) {
      const jobId = ((timestamp % 1000000) + i).toString().padStart(6, '0');
      jobIds.push(jobId);
    }
    console.log(`Using fallback JobIDs starting from ${jobIds[0]}`);
    return jobIds;
  }
}

// Helper function to sort jobs by postcode/location proximity
function sortJobsByProximity(jobs) {
  if (jobs.length === 0) return jobs;
  
  // Separate jobs with and without coordinates
  const jobsWithCoords = jobs.filter(job => {
    const lat = job.house?.latitude || job.address?.latitude || job.location?.latitude;
    const lng = job.house?.longitude || job.address?.longitude || job.location?.longitude;
    return lat != null && lng != null;
  });
  
  const jobsWithoutCoords = jobs.filter(job => {
    const lat = job.house?.latitude || job.address?.latitude || job.location?.latitude;
    const lng = job.house?.longitude || job.address?.longitude || job.location?.longitude;
    return lat == null || lng == null;
  });
  
  // If no jobs have coordinates, sort by postcode
  if (jobsWithCoords.length === 0) {
    return jobs.sort((a, b) => {
      const postcodeA = (a.house?.postcode || a.address?.postcode || '').toString();
      const postcodeB = (b.house?.postcode || b.address?.postcode || '').toString();
      return postcodeA.localeCompare(postcodeB);
    });
  }
  
  // Use nearest neighbor algorithm for jobs with coordinates
  const ordered = [];
  const remaining = [...jobsWithCoords];
  
  // Start with first job
  let current = remaining.shift();
  ordered.push(current);
  
  while (remaining.length > 0) {
    let nearestIndex = 0;
    let minDistance = Infinity;
    
    const currentLat = current.house?.latitude || current.address?.latitude || current.location?.latitude;
    const currentLng = current.house?.longitude || current.address?.longitude || current.location?.longitude;
    
    for (let i = 0; i < remaining.length; i++) {
      const jobLat = remaining[i].house?.latitude || remaining[i].address?.latitude || remaining[i].location?.latitude;
      const jobLng = remaining[i].house?.longitude || remaining[i].address?.longitude || remaining[i].location?.longitude;
      
      if (jobLat != null && jobLng != null) {
        const distance = calculateDistance(currentLat, currentLng, jobLat, jobLng);
        if (distance < minDistance) {
          minDistance = distance;
          nearestIndex = i;
        }
      }
    }
    
    current = remaining.splice(nearestIndex, 1)[0];
    ordered.push(current);
  }
  
  // Add jobs without coordinates at the end, sorted by postcode
  jobsWithoutCoords.sort((a, b) => {
    const postcodeA = (a.house?.postcode || a.address?.zipCode || '').toString();
    const postcodeB = (b.house?.postcode || b.address?.zipCode || '').toString();
    return postcodeA.localeCompare(postcodeB);
  });
  
  return [...ordered, ...jobsWithoutCoords];
}

// @route   GET /api/trueread/jobs
// @desc    Get all jobs
// @access  Private
router.get('/', protect, async (req, res) => {
  try {
    const { status, assignedTo, jobType, priority, page = 1, limit = 10 } = req.query;
    
    let query = {};
    
    if (status) {
      query.status = status;
    }
    
    if (assignedTo) {
      query.assignedTo = assignedTo;
    }

    if (jobType) {
      query.jobType = jobType;
    }

    if (priority) {
      query.priority = priority;
    }

    // If user is meter_reader, only show their jobs
    if (req.user.role === 'meter_reader') {
      query.assignedTo = req.user._id;
    }

    let jobs = await Job.find(query)
      .populate('house', 'address postcode city county latitude longitude meterType meterLocation')
      .populate('assignedTo', 'firstName lastName username employeeId department')
      .sort({ sequenceNumber: 1, scheduledDate: 1 }) // Sort by sequence number first, then scheduled date
      .limit(limit * 1)
      .skip((page - 1) * limit);
    
    // Ensure photos are included in the response and log for debugging
    jobs = jobs.map(job => {
      const jobObj = job.toObject();
      // Make sure photos and meterPhotos are included and are arrays
      if (!jobObj.photos || !Array.isArray(jobObj.photos)) {
        jobObj.photos = [];
      }
      if (!jobObj.meterPhotos || !Array.isArray(jobObj.meterPhotos)) {
        jobObj.meterPhotos = [];
      }
      
      // If meterPhotos exist but photos array is empty, populate photos from meterPhotos
      if (jobObj.meterPhotos.length > 0 && jobObj.photos.length === 0) {
        jobObj.photos = jobObj.meterPhotos
          .map((mp) => mp.photoUrl)
          .filter((url) => url && url.trim() !== '');
      }
      
      // Debug logging for photos - always log to help debugging
      console.log(`📸 Job ${jobObj._id} photos status:`, {
        photosCount: jobObj.photos?.length || 0,
        meterPhotosCount: jobObj.meterPhotos?.length || 0,
        photos: jobObj.photos || [],
        meterPhotos: jobObj.meterPhotos?.map(mp => mp.photoUrl) || []
      });
      
      return jobObj;
    });

    // Sort by postcode/location proximity for better route planning
    jobs = sortJobsByProximity(jobs);

    const total = await Job.countDocuments(query);

    res.json({
      jobs,
      totalPages: Math.ceil(total / limit),
      currentPage: page,
      total,
    });
  } catch (error) {
    console.error('Get jobs error:', error);
    res.status(500).json({ message: 'Server Error', error: error.message });
  }
});

// @route   POST /api/trueread/jobs
// @desc    Create a new job
// @access  Private (Admin only)
router.post('/', protect, async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Access denied. Admin only.' });
    }

    const jobData = req.body;
    
    // Validate that assigned user is from meter department
    if (!jobData.assignedTo) {
      return res.status(400).json({ 
        message: 'Assigned user is required' 
      });
    }
    
      const assignedUser = await User.findById(jobData.assignedTo);
      if (!assignedUser || assignedUser.department !== 'meter') {
        return res.status(400).json({ 
          message: 'Assigned user must be from meter department' 
        });
      }
    
    // Ensure assignedTo is converted to ObjectId
    const mongoose = require('mongoose');
    if (!mongoose.Types.ObjectId.isValid(jobData.assignedTo)) {
      return res.status(400).json({ 
        message: 'Invalid assigned user ID' 
      });
    }
    jobData.assignedTo = new mongoose.Types.ObjectId(jobData.assignedTo);
    
    // Add employeeId from assigned user
    if (assignedUser && assignedUser.employeeId) {
      jobData.employeeId = assignedUser.employeeId;
    }
    
    // Validate required address fields
    if (!jobData.address) {
      return res.status(400).json({ 
        message: 'Address information is required' 
      });
    }
    
    if (!jobData.address.street || !jobData.address.street.trim()) {
      return res.status(400).json({ 
        message: 'Street address is required' 
      });
    }
    
    if (!jobData.address.city || !jobData.address.city.trim()) {
      return res.status(400).json({ 
        message: 'City is required' 
      });
    }
    
    if (!jobData.address.state || !jobData.address.state.trim()) {
      return res.status(400).json({ 
        message: 'State/County is required' 
      });
    }
    
    if (!jobData.address.postcode || !jobData.address.postcode.trim()) {
      return res.status(400).json({ 
        message: 'Postcode is required' 
      });
    }
    
    // Set default country if not provided
    if (!jobData.address.country) {
      jobData.address.country = 'UK';
    }
    
    // Validate scheduled date - must be today or up to 2 days in the future
    if (!jobData.scheduledDate) {
      return res.status(400).json({ 
        message: 'Scheduled date is required' 
      });
    }
    
    // Handle different date formats
    let scheduledDate;
    if (typeof jobData.scheduledDate === 'string') {
      // Handle DD/MM/YYYY format
      if (jobData.scheduledDate.includes('/')) {
        const parts = jobData.scheduledDate.split('/');
        if (parts.length === 3) {
          scheduledDate = new Date(`${parts[2]}-${parts[1]}-${parts[0]}`);
        } else {
          scheduledDate = new Date(jobData.scheduledDate);
        }
      } else {
        scheduledDate = new Date(jobData.scheduledDate);
      }
    } else {
      scheduledDate = new Date(jobData.scheduledDate);
    }
    
    if (isNaN(scheduledDate.getTime())) {
      return res.status(400).json({ 
        message: 'Invalid scheduled date format' 
      });
    }
    
    jobData.scheduledDate = scheduledDate;
    
    const today = new Date();
    today.setHours(0, 0, 0, 0); // Start of today
    const maxFutureDate = new Date(today);
    maxFutureDate.setDate(maxFutureDate.getDate() + 2); // 2 days from today
    maxFutureDate.setHours(23, 59, 59, 999); // End of the 2nd day
    
    const scheduledDateOnly = new Date(scheduledDate);
    scheduledDateOnly.setHours(0, 0, 0, 0);
    
    if (scheduledDateOnly < today) {
      return res.status(400).json({ 
        message: 'Scheduled date cannot be in the past. Please select today or a future date (max 2 days).' 
      });
    }
    
    if (scheduledDateOnly > maxFutureDate) {
      return res.status(400).json({ 
        message: 'Scheduled date cannot be more than 2 days in the future.' 
      });
    }
    
    // Generate meaningful JobID
    if (!jobData.jobId) {
      jobData.jobId = await generateNextJobId();
    }
    
    // Assign sequence number if not provided
    // Sequence number should be the next number for this user on the scheduled date
    if (jobData.sequenceNumber === undefined || jobData.sequenceNumber === null) {
      const scheduledDate = jobData.scheduledDate ? new Date(jobData.scheduledDate) : new Date();
      const startOfDay = new Date(scheduledDate.getFullYear(), scheduledDate.getMonth(), scheduledDate.getDate());
      const endOfDay = new Date(scheduledDate.getFullYear(), scheduledDate.getMonth(), scheduledDate.getDate() + 1);
      
      // Find the highest sequence number for this user on this date
      const lastJob = await Job.findOne({
        assignedTo: jobData.assignedTo,
        scheduledDate: {
          $gte: startOfDay,
          $lt: endOfDay
        },
        sequenceNumber: { $ne: null }
      })
      .sort({ sequenceNumber: -1 })
      .select('sequenceNumber');
      
      jobData.sequenceNumber = lastJob && lastJob.sequenceNumber !== null ? lastJob.sequenceNumber + 1 : 1;
    }
    
    const job = await Job.create(jobData);

    // Populate the job with house and user data
    const populatedJob = await Job.findById(job._id)
      .populate('house', 'address postcode city county latitude longitude meterType')
      .populate('assignedTo', 'firstName lastName username employeeId department');

    res.status(201).json(populatedJob);
    
    // Emit WebSocket event for job creation
    if (global.io) {
      // Notify admin room
      global.io.to('admin_room').emit('jobUpdate', {
        type: 'jobCreated',
        job: populatedJob,
        timestamp: new Date()
      });

      // Also notify the assigned user about new job
      if (populatedJob.assignedTo && populatedJob.assignedTo._id) {
        global.io.to(`user_${populatedJob.assignedTo._id}`).emit('jobUpdate', {
          type: 'newJobAssigned',
          job: populatedJob,
          timestamp: new Date(),
          message: 'You have been assigned a new job'
        });
      }
    }
  } catch (error) {
    console.error('Create job error:', error);
    
    // Handle Mongoose validation errors
    if (error.name === 'ValidationError') {
      const errors = Object.values(error.errors).map((err) => err.message);
      return res.status(400).json({ 
        message: 'Validation Error', 
        errors: errors,
        error: errors.join(', ')
      });
    }
    
    // Handle duplicate key errors
    if (error.code === 11000) {
      return res.status(400).json({ 
        message: 'Duplicate entry. A job with this ID already exists.',
        error: error.message
      });
    }
    
    // Handle other errors
    res.status(500).json({ 
      message: 'Server Error', 
      error: error.message || 'An unexpected error occurred',
      details: process.env.NODE_ENV === 'development' ? error.stack : undefined
    });
  }
});

// Configure multer for Excel file uploads
const excelStorage = multer.memoryStorage();
const excelUpload = multer({
  storage: excelStorage,
  limits: {
    fileSize: 10 * 1024 * 1024 // 10MB limit
  },
  fileFilter: function (req, file, cb) {
    const allowedMimes = [
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', // .xlsx
      'application/vnd.ms-excel', // .xls
      'application/vnd.ms-excel.sheet.macroEnabled.12', // .xlsm
      'text/csv' // .csv
    ];
    if (allowedMimes.includes(file.mimetype) || file.originalname.match(/\.(xlsx|xls|csv)$/i)) {
      cb(null, true);
    } else {
      cb(new Error('Only Excel files (.xlsx, .xls, .csv) are allowed'), false);
    }
  }
});

// Helper function to geocode address
async function geocodeAddress(addressString) {
  try {
    // Using Nominatim (OpenStreetMap) geocoding API - free, no API key required
    // Add more specific parameters for better accuracy
    const encodedAddress = encodeURIComponent(addressString);
    
    // Try with more specific parameters first - use UK-specific search for better accuracy
    // Add country code and postal code priority for UK addresses
    let searchUrl = `https://nominatim.openstreetmap.org/search?format=json&q=${encodedAddress}&limit=1&addressdetails=1&extratags=1&namedetails=1&countrycodes=gb`;
    
    // If address contains postcode, prioritize it
    const postcodeMatch = addressString.match(/\b[A-Z]{1,2}\d{1,2}[A-Z]?\s?\d[A-Z]{2}\b/i);
    if (postcodeMatch) {
      const postcode = postcodeMatch[0].replace(/\s+/g, '').toUpperCase();
      searchUrl += `&postalcode=${encodeURIComponent(postcode)}`;
    }
    
    const response = await axios.get(searchUrl, {
      headers: {
        'User-Agent': 'TrueRead-App/1.0',
        'Accept-Language': 'en-GB,en'
      },
      timeout: 10000 // Increased timeout for better reliability
    });

    if (response.data && response.data.length > 0) {
      const result = response.data[0];
      const lat = parseFloat(result.lat);
      const lon = parseFloat(result.lon);
      const importance = parseFloat(result.importance) || 0.5;
      
      // Log geocoding result for debugging
      console.log(`Geocoded "${addressString}" to: ${lat}, ${lon} (importance: ${importance}, type: ${result.type || 'unknown'})`);
      
      // Validate coordinates are reasonable
      if (isNaN(lat) || isNaN(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
        console.error('Invalid coordinates from geocoding:', lat, lon);
        return null;
      }
      
      // Check if geocoding result has good accuracy (importance > 0.3 is usually good)
      // Lower importance means less accurate (e.g., city-level instead of street-level)
      if (importance < 0.3) {
        console.warn(`⚠️ Low geocoding accuracy (importance: ${importance}) for: ${addressString}`);
        console.warn(`   Result type: ${result.type}, Display: ${result.display_name}`);
        // Still return it, but log the warning
      }
      
      return {
        latitude: lat,
        longitude: lon,
        accuracy: importance, // Store importance/accuracy score
        displayName: result.display_name || addressString,
        type: result.type || 'unknown'
      };
    }
    
    console.warn(`No geocoding results for: ${addressString}`);
    return null;
  } catch (error) {
    console.error('Geocoding error:', error.message);
    // Try fallback geocoding service if Nominatim fails
    try {
      // Fallback: Try Google Geocoding API (if API key is available) or use a different service
      // For now, just log the error and return null
      console.error('Geocoding failed, address may need manual coordinates:', addressString);
    } catch (fallbackError) {
      console.error('Fallback geocoding also failed:', fallbackError.message);
    }
    return null;
  }
}

// Helper function to order jobs by nearest neighbor (location-based ordering)
function orderJobsByLocation(jobsWithCoords) {
  if (jobsWithCoords.length === 0) return [];

  // Use nearest neighbor algorithm
  const ordered = [];
  const remaining = [...jobsWithCoords];
  
  // Start with first job
  let current = remaining.shift();
  ordered.push(current);

  while (remaining.length > 0) {
    // Find nearest job to current
    let nearestIndex = 0;
    let minDistance = Infinity;

    for (let i = 0; i < remaining.length; i++) {
      const distance = calculateDistance(
        current.latitude, current.longitude,
        remaining[i].latitude, remaining[i].longitude
      );
      if (distance < minDistance) {
        minDistance = distance;
        nearestIndex = i;
      }
    }

    current = remaining.splice(nearestIndex, 1)[0];
    ordered.push(current);
  }

  return ordered;
}

// @route   POST /api/trueread/jobs/upload-excel
// @desc    Upload Excel file with job details and create jobs ordered by location
// @access  Private (Admin only)
router.post('/upload-excel', protect, excelUpload.single('excelFile'), async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Access denied. Admin only.' });
    }

    if (!req.file) {
      return res.status(400).json({ message: 'No Excel file uploaded' });
    }

    const { assignedTo, scheduledDate, priority = 'medium' } = req.body;

    if (!assignedTo) {
      return res.status(400).json({ message: 'Assigned user is required' });
    }

    // Validate assigned user
    const assignedUser = await User.findById(assignedTo);
    if (!assignedUser || assignedUser.department !== 'meter') {
      return res.status(400).json({ message: 'Assigned user must be from meter department' });
    }
    
    // Get employeeId from assigned user
    const employeeId = assignedUser.employeeId || '';
    
    // Validate scheduled date - must be today or up to 2 days in the future
    if (scheduledDate) {
      const scheduledDateObj = scheduledDate.includes('T') ? new Date(scheduledDate) : new Date(scheduledDate + 'T00:00:00');
      const today = new Date();
      today.setHours(0, 0, 0, 0); // Start of today
      const maxFutureDate = new Date(today);
      maxFutureDate.setDate(maxFutureDate.getDate() + 2); // 2 days from today
      maxFutureDate.setHours(23, 59, 59, 999); // End of the 2nd day
      
      const scheduledDateOnly = new Date(scheduledDateObj);
      scheduledDateOnly.setHours(0, 0, 0, 0);
      
      if (scheduledDateOnly < today) {
        return res.status(400).json({ 
          message: 'Scheduled date cannot be in the past. Please select today or a future date (max 2 days).' 
        });
      }
      
      if (scheduledDateOnly > maxFutureDate) {
        return res.status(400).json({ 
          message: 'Scheduled date cannot be more than 2 days in the future.' 
        });
      }
    }

    // Parse Excel file
    const workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];
    const jsonData = XLSX.utils.sheet_to_json(worksheet);

    console.log(`Excel file parsed: ${jsonData.length} rows found`);

    if (jsonData.length === 0) {
      return res.status(400).json({ message: 'Excel file is empty' });
    }

    // Log first row to help debug column mapping
    if (jsonData.length > 0) {
      console.log('Sample row data:', JSON.stringify(jsonData[0], null, 2));
    }

    // Expected columns: street, city, state, postcode, jobType, sup, jt, cust, meterMake, meterModel, meterSerialNumber, notes
    const jobsData = [];
    const jobsWithCoords = [];

    // Process each row and geocode addresses
    for (let i = 0; i < jsonData.length; i++) {
      const row = jsonData[i];
      
      // Build address string
      const street = (row.street || row.Street || row.address || row.Address || '').toString().trim();
      const city = (row.city || row.City || '').toString().trim();
      const state = (row.state || row.State || '').toString().trim();
      const postcode = (row.postcode || row.Postcode || row.zipCode || row['zipCode'] || row['Zip Code'] || row['Postcode'] || '').toString().trim();
      
      if (!street || !city || !state) {
        console.warn(`Skipping row ${i + 1}: Missing required address fields (street: "${street}", city: "${city}", state: "${state}")`);
        console.warn(`Row ${i + 1} data:`, JSON.stringify(row, null, 2));
        continue;
      }

      // Build address string with all available components for better geocoding accuracy
      const addressParts = [];
      if (street) addressParts.push(street);
      if (city) addressParts.push(city);
      if (state) addressParts.push(state);
      if (postcode) addressParts.push(postcode);
      const addressString = addressParts.join(', ');

      // Geocode address with retry logic for better accuracy
      let coords = null;
      let retryCount = 0;
      while (coords === null && retryCount < 3) {
        coords = await geocodeAddress(addressString);
        if (coords === null && retryCount < 2) {
          // Wait a bit longer between retries
          await new Promise(resolve => setTimeout(resolve, 2000));
          retryCount++;
        } else {
          break;
        }
      }
      
      const jobData = {
        jobType: (row.jobType || row['Job Type'] || row.type || 'electricity').toString().toLowerCase(),
        address: {
          street,
          city,
          state,
          postcode,
          country: 'USA'
        },
        assignedTo: new mongoose.Types.ObjectId(assignedTo),
        employeeId: employeeId, // Add employeeId from assigned user
        priority: (row.priority || priority).toString().toLowerCase(),
        status: 'pending',
        scheduledDate: (() => {
          // Validate and set scheduled date
          let jobScheduledDate = scheduledDate ? (scheduledDate.includes('T') ? new Date(scheduledDate) : new Date(scheduledDate + 'T00:00:00')) : new Date();
          
          // Validate scheduled date - must be today or up to 2 days in the future
          const today = new Date();
          today.setHours(0, 0, 0, 0);
          const maxFutureDate = new Date(today);
          maxFutureDate.setDate(maxFutureDate.getDate() + 2);
          maxFutureDate.setHours(23, 59, 59, 999);
          
          const scheduledDateOnly = new Date(jobScheduledDate);
          scheduledDateOnly.setHours(0, 0, 0, 0);
          
          if (scheduledDateOnly < today) {
            console.warn(`Row ${i + 1}: Scheduled date is in the past, using today's date instead`);
            return new Date();
          } else if (scheduledDateOnly > maxFutureDate) {
            console.warn(`Row ${i + 1}: Scheduled date is more than 2 days in the future, using max future date instead`);
            return maxFutureDate;
          }
          
          return jobScheduledDate;
        })(),
        sup: (row.sup || row.Sup || row.supplier || '').toString().trim(),
        jt: (row.jt || row.JT || row['Job Title'] || '').toString().trim(),
        cust: (row.cust || row.Cust || row.customer || '').toString().trim(),
        meterMake: (row.meterMake || row['Meter Make'] || row.make || '').toString().trim(),
        meterModel: (row.meterModel || row['Meter Model'] || row.model || '').toString().trim(),
        meterSerialNumber: (row.meterSerialNumber || row['Meter Serial Number'] || row.serialNumber || '').toString().trim(),
        notes: (row.notes || row.Notes || '').toString().trim(),
      };

      // Add location if geocoded - ensure coordinates are properly stored
      if (coords) {
        // Store coordinates in multiple places for reliability
        jobData.address.latitude = coords.latitude;
        jobData.address.longitude = coords.longitude;
        jobData.location = { 
          latitude: coords.latitude, 
          longitude: coords.longitude 
        };
        // Also add top-level for sorting (will be removed before saving)
        jobsWithCoords.push({ 
          ...jobData, 
          latitude: coords.latitude, 
          longitude: coords.longitude 
        });
        console.log(`✅ Geocoded job ${i + 1}: ${addressString} -> ${coords.latitude}, ${coords.longitude}`);
      } else {
        console.warn(`⚠️ Failed to geocode job ${i + 1}: ${addressString}`);
        jobsWithCoords.push({ ...jobData, latitude: null, longitude: null });
      }

      jobsData.push(jobData);

      // Rate limiting for geocoding (avoid too many requests)
      if (i < jsonData.length - 1) {
        await new Promise(resolve => setTimeout(resolve, 1000)); // 1 second delay
      }
    }

    // Order jobs by nearest neighbor algorithm
    const orderedJobs = orderJobsByLocation(jobsWithCoords.filter(j => j.latitude !== null));
    const jobsWithoutCoords = jobsWithCoords.filter(j => j.latitude === null);

    console.log(`Total jobs to create: ${orderedJobs.length + jobsWithoutCoords.length}`);
    console.log(`Jobs with coordinates: ${orderedJobs.length}, Jobs without coordinates: ${jobsWithoutCoords.length}`);

    // Assign sequence numbers and generate JobIDs
    let sequenceNumber = 1;
    const jobsToCreate = [];
    const totalJobsToCreate = orderedJobs.length + jobsWithoutCoords.length;
    
    // Generate all JobIDs at once to avoid race conditions
    const jobIds = await generateJobIds(totalJobsToCreate);
    let jobIdIndex = 0;

    // Add ordered jobs first
    for (const job of orderedJobs) {
      // Remove top-level latitude/longitude (used only for sorting)
      // But keep address.latitude/longitude and location object
      const { latitude, longitude, ...jobData } = job;
      jobData.sequenceNumber = sequenceNumber++;
      // Assign JobID from pre-generated list
      jobData.jobId = jobIds[jobIdIndex++];
      
      // Ensure coordinates are properly set in address and location
      // (They should already be set, but double-check)
      if (jobData.address && jobData.address.latitude && jobData.address.longitude) {
        // Ensure location object is properly structured
        if (!jobData.location || !jobData.location.latitude) {
          jobData.location = {
            latitude: jobData.address.latitude,
            longitude: jobData.address.longitude
          };
        }
        console.log(`✅ Job ${jobData.sequenceNumber} coordinates: ${jobData.address.latitude}, ${jobData.address.longitude}`);
      }
      
      jobsToCreate.push(jobData);
    }

    // Add jobs without coordinates at the end
    for (const job of jobsWithoutCoords) {
      const { latitude, longitude, ...jobData } = job;
      jobData.sequenceNumber = sequenceNumber++;
      // Assign JobID from pre-generated list
      jobData.jobId = jobIds[jobIdIndex++];
      jobsToCreate.push(jobData);
    }

    if (jobsToCreate.length === 0) {
      console.error('No jobs to create after processing Excel file');
      return res.status(400).json({ 
        message: 'No valid jobs found in Excel file. Please check the file format and required columns (street, city, state).' 
      });
    }

    console.log(`Creating ${jobsToCreate.length} jobs...`);

    // Create jobs in bulk
    let createdJobs;
    try {
      createdJobs = await Job.insertMany(jobsToCreate);
      console.log(`Successfully created ${createdJobs.length} jobs in database`);
    } catch (insertError) {
      console.error('Error inserting jobs:', insertError);
      
      // Check if it's a duplicate key error (jobId conflict)
      if (insertError.code === 11000) {
        // Try to find which jobId caused the conflict
        const duplicateKey = insertError.keyPattern || insertError.keyValue;
        return res.status(400).json({ 
          message: `Duplicate JobID detected. Please try uploading again. Error: ${insertError.message}`,
          error: 'DUPLICATE_JOBID'
        });
      }
      
      // Check for validation errors
      if (insertError.name === 'ValidationError') {
        const validationErrors = Object.values(insertError.errors || {}).map(err => err.message);
        return res.status(400).json({ 
          message: `Validation error: ${validationErrors.join(', ')}`,
          errors: validationErrors
        });
      }
      
      throw insertError; // Re-throw if it's not a handled error
    }

    // Populate created jobs
    const populatedJobs = await Job.find({ _id: { $in: createdJobs.map(j => j._id) } })
      .populate('assignedTo', 'firstName lastName username employeeId department');

    // Emit WebSocket event to admin room
    if (global.io) {
      global.io.to('admin_room').emit('jobUpdate', {
        type: 'jobsBulkCreated',
        count: createdJobs.length,
        jobs: populatedJobs,
        timestamp: new Date()
      });

      // Also notify the assigned user about new jobs
      global.io.to(`user_${assignedTo}`).emit('jobUpdate', {
        type: 'newJobsAssigned',
        count: createdJobs.length,
        jobs: populatedJobs,
        timestamp: new Date(),
        message: `You have been assigned ${createdJobs.length} new job(s)`
      });

      console.log(`WebSocket notifications sent to admin_room and user_${assignedTo}`);
    }

    res.status(201).json({
      success: true,
      message: `Successfully created ${createdJobs.length} jobs ordered by location`,
      count: createdJobs.length,
      jobs: populatedJobs
    });
  } catch (error) {
    console.error('Excel upload error:', error);
    console.error('Error stack:', error.stack);
    
    // Provide more detailed error messages
    let errorMessage = 'Server Error';
    let statusCode = 500;
    
    if (error.message) {
      errorMessage = error.message;
    }
    
    // Handle specific error types
    if (error.code === 11000) {
      statusCode = 400;
      errorMessage = `Duplicate entry detected: ${error.message}`;
    } else if (error.name === 'ValidationError') {
      statusCode = 400;
      const validationErrors = Object.values(error.errors || {}).map(err => err.message);
      errorMessage = `Validation error: ${validationErrors.join(', ')}`;
    } else if (error.response) {
      // Axios error
      statusCode = error.response.status || 500;
      errorMessage = error.response.data?.message || error.message;
    }
    
    res.status(statusCode).json({ 
      message: errorMessage, 
      error: error.message,
      ...(process.env.NODE_ENV === 'development' && { stack: error.stack })
    });
  }
});

// @route   GET /api/trueread/jobs/assigned
// @desc    Get jobs assigned to current user (for mobile app)
// @access  Private (Meter readers only)
router.get('/assigned', protect, async (req, res) => {
  try {
    if (req.user.role !== 'meter_reader') {
      return res.status(403).json({ message: 'Access denied. Meter readers only.' });
    }

    const { status, jobType, priority } = req.query;
    
    let query = { assignedTo: req.user._id };
    
    if (status) {
      query.status = status;
    }
    
    if (jobType) {
      query.jobType = jobType;
    }

    if (priority) {
      query.priority = priority;
    }

    let jobs = await Job.find(query)
      .populate('house', 'address postcode city county latitude longitude meterType meterLocation')
      .populate('assignedTo', 'firstName lastName username employeeId department')
      .sort({ sequenceNumber: 1, scheduledDate: 1 }); // Sort by sequence number first, then scheduled date

    // Sort by postcode/location proximity for better route planning
    jobs = sortJobsByProximity(jobs);

    res.json({
      jobs,
      count: jobs.length,
      user: {
        _id: req.user.id,
        firstName: req.user.firstName,
        lastName: req.user.lastName,
        username: req.user.username,
      }
    });
  } catch (error) {
    console.error('Get assigned jobs error:', error);
    res.status(500).json({ message: 'Server Error', error: error.message });
  }
});

// @route   GET /api/trueread/jobs/today
// @desc    Get today's jobs and jobs scheduled up to 2 days in the future (for mobile app)
// @access  Private (Meter readers only)
router.get('/today', protect, async (req, res) => {
  try {
    if (req.user.role !== 'meter_reader') {
      return res.status(403).json({ message: 'Access denied. Meter readers only.' });
    }

    const today = new Date();
    const startOfDay = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    // Allow jobs scheduled for today and up to 2 days in the future
    const endOfDay = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 3); // +3 to include the full 2 days

    const { status, jobType, priority } = req.query;
    
    let query = { 
      assignedTo: req.user._id,
      scheduledDate: {
        $gte: startOfDay,
        $lt: endOfDay
      }
    };
    
    if (status) {
      query.status = status;
    }
    
    if (jobType) {
      query.jobType = jobType;
    }

    if (priority) {
      query.priority = priority;
    }

    let jobs = await Job.find(query)
      .populate('house', 'address postcode city county latitude longitude meterType meterLocation')
      .populate('assignedTo', 'firstName lastName username employeeId department')
      .sort({ sequenceNumber: 1, scheduledDate: 1 }); // Sort by sequence number first, then scheduled date
    // createdAt is automatically included via timestamps: true in the model

    // Sort by postcode/location proximity for better route planning
    jobs = sortJobsByProximity(jobs);

    // Get job counts by status
    const pendingCount = await Job.countDocuments({
      ...query,
      status: 'pending'
    });
    
    const inProgressCount = await Job.countDocuments({
      ...query,
      status: 'in_progress'
    });
    
    const completedCount = await Job.countDocuments({
      ...query,
      status: 'completed'
    });

    res.json({
      jobs,
      count: jobs.length,
      counts: {
        pending: pendingCount,
        inProgress: inProgressCount,
        completed: completedCount,
        total: jobs.length
      },
      date: today.toISOString().split('T')[0],
      user: {
        _id: req.user.id,
        firstName: req.user.firstName,
        lastName: req.user.lastName,
        username: req.user.username,
      }
    });
  } catch (error) {
    console.error('Get today\'s jobs error:', error);
    res.status(500).json({ message: 'Server Error', error: error.message });
  }
});

// @route   GET /api/trueread/jobs/today-geo
// @desc    Get today's jobs and jobs scheduled up to 2 days in the future, sorted by geographical distance
// @access  Private (Meter readers only)
router.get('/today-geo', protect, async (req, res) => {
  try {
    if (req.user.role !== 'meter_reader') {
      return res.status(403).json({ message: 'Access denied. Meter readers only.' });
    }

    const today = new Date();
    const startOfDay = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    // Allow jobs scheduled for today and up to 2 days in the future
    const endOfDay = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 3); // +3 to include the full 2 days

    const { status, jobType, priority, userLatitude, userLongitude } = req.query;
    
    let query = { 
      assignedTo: req.user._id,
      scheduledDate: {
        $gte: startOfDay,
        $lt: endOfDay
      }
    };
    
    if (status) {
      query.status = status;
    }
    
    if (jobType) {
      query.jobType = jobType;
    }

    if (priority) {
      query.priority = priority;
    }

    let jobs = await Job.find(query)
      .populate('house', 'address postcode city county latitude longitude meterType meterLocation')
      .populate('assignedTo', 'firstName lastName username employeeId department')
      .sort({ sequenceNumber: 1, scheduledDate: 1 }); // Sort by sequence number first, then scheduled date

    // Sort by postcode/location proximity for better route planning
    jobs = sortJobsByProximity(jobs);

    // If user location is provided, add distance from user for display
    if (userLatitude && userLongitude) {
      const userLat = parseFloat(userLatitude);
      const userLng = parseFloat(userLongitude);

      jobs.forEach(job => {
        const lat = job.house?.latitude || job.address?.latitude || job.location?.latitude;
        const lng = job.house?.longitude || job.address?.longitude || job.location?.longitude;
        
        if (lat != null && lng != null) {
          const distance = calculateDistance(userLat, userLng, lat, lng);
          job.distanceFromUser = distance;
        } else {
          job.distanceFromUser = Infinity; // Put jobs without location at the end
        }
      });
    }

    // Get job counts by status
    const pendingCount = await Job.countDocuments({
      ...query,
      status: 'pending'
    });
    
    const inProgressCount = await Job.countDocuments({
      ...query,
      status: 'in_progress'
    });
    
    const completedCount = await Job.countDocuments({
      ...query,
      status: 'completed'
    });

    res.json({
      jobs,
      count: jobs.length,
      counts: {
        pending: pendingCount,
        inProgress: inProgressCount,
        completed: completedCount,
        total: jobs.length
      },
      date: today.toISOString().split('T')[0],
      user: {
        _id: req.user.id,
        firstName: req.user.firstName,
        lastName: req.user.lastName,
        username: req.user.username,
      }
    });
  } catch (error) {
    console.error('Get today\'s jobs geo error:', error);
    res.status(500).json({ message: 'Server Error', error: error.message });
  }
});

// Helper function to calculate distance between two coordinates (Haversine formula)
function calculateDistance(lat1, lon1, lat2, lon2) {
  const R = 3959; // Radius of the Earth in miles
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = 
    Math.sin(dLat/2) * Math.sin(dLat/2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * 
    Math.sin(dLon/2) * Math.sin(dLon/2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
  const distance = R * c; // Distance in miles
  return distance;
}

// @route   GET /api/trueread/jobs/my-count
// @desc    Get job counts for current user (meter readers only)
// @access  Private (Meter readers only)
router.get('/my-count', protect, async (req, res) => {
  try {
    // Only meter readers can access this endpoint
    if (req.user.role !== 'meter_reader') {
      return res.status(403).json({ message: 'Access denied. Meter readers only.' });
    }

    const { status, jobType, priority, dateRange } = req.query;

    let query = { assignedTo: req.user._id };

    // Add filters
    if (status) {
      query.status = status;
    }
    
    if (jobType) {
      query.jobType = jobType;
    }

    if (priority) {
      query.priority = priority;
    }

    // Add date range filter if provided
    if (dateRange === 'today') {
      const today = new Date();
      const startOfDay = new Date(today.getFullYear(), today.getMonth(), today.getDate());
      const endOfDay = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
      query.scheduledDate = {
        $gte: startOfDay,
        $lt: endOfDay
      };
    }

    // Get total count
    const totalCount = await Job.countDocuments(query);

    // Get counts by status
    const pendingCount = await Job.countDocuments({ ...query, status: 'pending' });
    const inProgressCount = await Job.countDocuments({ ...query, status: 'in_progress' });
    const completedCount = await Job.countDocuments({ ...query, status: 'completed' });
    const cancelledCount = await Job.countDocuments({ ...query, status: 'cancelled' });

    // Get counts by job type
    const electricityCount = await Job.countDocuments({ ...query, jobType: 'electricity' });
    const gasCount = await Job.countDocuments({ ...query, jobType: 'gas' });
    const waterCount = await Job.countDocuments({ ...query, jobType: 'water' });

    // Get counts by priority
    const highPriorityCount = await Job.countDocuments({ ...query, priority: 'high' });
    const mediumPriorityCount = await Job.countDocuments({ ...query, priority: 'medium' });
    const lowPriorityCount = await Job.countDocuments({ ...query, priority: 'low' });

    res.json({
      success: true,
      data: {
        user: {
          _id: req.user.id,
          firstName: req.user.firstName,
          lastName: req.user.lastName,
          username: req.user.username,
          employeeId: req.user.employeeId,
          department: req.user.department
        },
        counts: {
          total: totalCount,
          byStatus: {
            pending: pendingCount,
            inProgress: inProgressCount,
            completed: completedCount,
            cancelled: cancelledCount
          },
          byJobType: {
            electricity: electricityCount,
            gas: gasCount,
            water: waterCount
          },
          byPriority: {
            high: highPriorityCount,
            medium: mediumPriorityCount,
            low: lowPriorityCount
          }
        },
        filters: {
          status,
          jobType,
          priority,
          dateRange
        }
      }
    });
  } catch (error) {
    console.error('Get my job count error:', error);
    res.status(500).json({ message: 'Server Error', error: error.message });
  }
});

// @route   GET /api/trueread/jobs/user/:userId/count
// @desc    Get job counts for a specific user (where department === 'meter')
// @access  Private (Admin only)
router.get('/user/:userId/count', protect, async (req, res) => {
  try {
    // Only admin can access this endpoint
    if (req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Access denied. Admin only.' });
    }

    const { userId } = req.params;
    const { status, jobType, priority, dateRange } = req.query;

    // Verify the user exists and has department === 'meter'
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    if (user.department !== 'meter') {
      return res.status(400).json({ message: 'User is not a meter reader' });
    }

    let query = { assignedTo: userId };

    // Add filters
    if (status) {
      query.status = status;
    }
    
    if (jobType) {
      query.jobType = jobType;
    }

    if (priority) {
      query.priority = priority;
    }

    // Add date range filter if provided
    if (dateRange === 'today') {
      const today = new Date();
      const startOfDay = new Date(today.getFullYear(), today.getMonth(), today.getDate());
      const endOfDay = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
      query.scheduledDate = {
        $gte: startOfDay,
        $lt: endOfDay
      };
    }

    // Get total count
    const totalCount = await Job.countDocuments(query);

    // Get counts by status
    const pendingCount = await Job.countDocuments({ ...query, status: 'pending' });
    const inProgressCount = await Job.countDocuments({ ...query, status: 'in_progress' });
    const completedCount = await Job.countDocuments({ ...query, status: 'completed' });
    const cancelledCount = await Job.countDocuments({ ...query, status: 'cancelled' });

    // Get counts by job type
    const electricityCount = await Job.countDocuments({ ...query, jobType: 'electricity' });
    const gasCount = await Job.countDocuments({ ...query, jobType: 'gas' });
    const waterCount = await Job.countDocuments({ ...query, jobType: 'water' });

    // Get counts by priority
    const highPriorityCount = await Job.countDocuments({ ...query, priority: 'high' });
    const mediumPriorityCount = await Job.countDocuments({ ...query, priority: 'medium' });
    const lowPriorityCount = await Job.countDocuments({ ...query, priority: 'low' });

    res.json({
      success: true,
      data: {
        user: {
          _id: user._id,
          firstName: user.firstName,
          lastName: user.lastName,
          username: user.username,
          employeeId: user.employeeId,
          department: user.department
        },
        counts: {
          total: totalCount,
          byStatus: {
            pending: pendingCount,
            inProgress: inProgressCount,
            completed: completedCount,
            cancelled: cancelledCount
          },
          byJobType: {
            electricity: electricityCount,
            gas: gasCount,
            water: waterCount
          },
          byPriority: {
            high: highPriorityCount,
            medium: mediumPriorityCount,
            low: lowPriorityCount
          }
        },
        filters: {
          status,
          jobType,
          priority,
          dateRange
        }
      }
    });
  } catch (error) {
    console.error('Get user job count error:', error);
    res.status(500).json({ message: 'Server Error', error: error.message });
  }
});

// @route   GET /api/trueread/jobs/debug-data
// @desc    Debug endpoint to check job data (Admin only)
// @access  Private (Admin only)
router.get('/debug-data', protect, async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Access denied. Admin only.' });
    }

    // Get all jobs with basic info
    const allJobs = await Job.find({})
      .populate('assignedTo', 'firstName lastName username employeeId')
      .select('status distanceTraveled completedDate scheduledDate jobType')
      .sort({ createdAt: -1 })
      .limit(10);

    // Get job counts by status
    const statusCounts = await Job.aggregate([
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 }
        }
      }
    ]);

    // Get jobs with distance data
    const jobsWithDistance = await Job.find({
      distanceTraveled: { $exists: true, $gt: 0 }
    }).countDocuments();

    // Get completed jobs count
    const completedJobsCount = await Job.find({
      status: 'completed'
    }).countDocuments();

    // Get jobs by status for each user
    const jobsByUserAndStatus = await Job.aggregate([
      {
        $group: {
          _id: {
            userId: '$assignedTo',
            status: '$status'
          },
          count: { $sum: 1 }
        }
      },
      {
        $lookup: {
          from: 'users',
          localField: '_id.userId',
          foreignField: '_id',
          as: 'user'
        }
      },
      {
        $unwind: '$user'
      },
      {
        $project: {
          userName: { $concat: ['$user.firstName', ' ', '$user.lastName'] },
          status: '$_id.status',
          count: 1
        }
      }
    ]);

    res.json({
      success: true,
      debug: {
        totalJobs: allJobs.length,
        recentJobs: allJobs,
        statusCounts,
        jobsWithDistance,
        completedJobsCount,
        jobsByUserAndStatus,
        sampleJobs: allJobs.slice(0, 5)
      }
    });
  } catch (error) {
    console.error('Debug data error:', error);
    res.status(500).json({ message: 'Server Error', error: error.message });
  }
});

// @route   PUT /api/trueread/jobs/:id/test-complete
// @desc    Test endpoint to mark a job as completed (for debugging)
// @access  Private (Admin only)
router.put('/:id/test-complete', protect, async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Access denied. Admin only.' });
    }

    const job = await Job.findById(req.params.id);
    
    if (!job) {
      return res.status(404).json({ message: 'Job not found' });
    }

    // Mark job as completed with some test data
    const updatedJob = await Job.findByIdAndUpdate(
      req.params.id,
      {
        status: 'completed',
        completedDate: new Date(),
        distanceTraveled: 5.2, // Test distance in miles
        endLocation: {
          latitude: 51.5074,
          longitude: -0.1278,
          timestamp: new Date()
        }
      },
      { new: true, runValidators: true }
    )
      .populate('assignedTo', 'firstName lastName username employeeId department')
      .populate('house', 'address postcode city county latitude longitude meterType');

    res.json({
      success: true,
      job: updatedJob,
      message: 'Job marked as completed for testing'
    });
  } catch (error) {
    console.error('Test complete job error:', error);
    res.status(500).json({ message: 'Server Error', error: error.message });
  }
});

// @route   GET /api/trueread/jobs/wage-report
// @desc    Get wage calculation report for all users (Admin only)
// @access  Private (Admin only)
router.get('/wage-report', protect, async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Access denied. Admin only.' });
    }

    const { userId, startDate, endDate, ratePerMile = 0.50, fuelAllowancePerJob = 1.00 } = req.query;

    // Build date filter
    let dateFilter = {};
    if (startDate && endDate) {
      dateFilter = {
        scheduledDate: {
          $gte: new Date(startDate),
          $lte: new Date(endDate)
        }
      };
    } else if (startDate) {
      dateFilter = {
        scheduledDate: {
          $gte: new Date(startDate)
        }
      };
    } else if (endDate) {
      dateFilter = {
        scheduledDate: {
          $lte: new Date(endDate)
        }
      };
    }

    // Build user filter
    let userFilter = {};
    if (userId) {
      userFilter = { assignedTo: userId };
    }

    // Get all jobs with filters
    const jobs = await Job.find({
      ...dateFilter,
      ...userFilter
    })
      .populate('assignedTo', 'firstName lastName username employeeId department')
      .populate('house', 'address postcode city county latitude longitude meterType')
      .sort({ scheduledDate: -1 });

    // Group jobs by user and calculate wages
    const userWageMap = new Map();

    jobs.forEach(job => {
      const userId = job.assignedTo._id.toString();
      
      if (!userWageMap.has(userId)) {
        userWageMap.set(userId, {
          user: job.assignedTo,
          totalDistance: 0,
          totalJobs: 0,
          completedJobs: 0,
          baseWage: 0,
          fuelAllowance: 0,
          totalWage: 0,
          jobs: []
        });
      }

      const userData = userWageMap.get(userId);
      
      // Count all jobs
      userData.totalJobs += 1;
      
      // Count completed jobs and add distance
      if (job.status === 'completed') {
        userData.completedJobs += 1;
        
        if (job.distanceTraveled && job.distanceTraveled > 0) {
          userData.totalDistance += job.distanceTraveled;
        }
      }
      
      // Add job to list
      userData.jobs.push({
        _id: job._id,
        jobType: job.jobType,
        status: job.status,
        scheduledDate: job.scheduledDate,
        completedDate: job.completedDate,
        distanceTraveled: job.distanceTraveled || 0,
        address: job.house ? {
          street: job.house.address,
          city: job.house.city,
          county: job.house.county,
          postcode: job.house.postcode
        } : null
      });
    });

    // Calculate wages for each user
    const wageData = Array.from(userWageMap.values()).map(data => {
      const baseWage = data.totalDistance * parseFloat(ratePerMile);
      const fuelAllowance = data.completedJobs * parseFloat(fuelAllowancePerJob);
      const totalWage = baseWage + fuelAllowance;

      return {
        ...data,
        baseWage,
        fuelAllowance,
        totalWage,
        averageDistancePerJob: data.completedJobs > 0 ? data.totalDistance / data.completedJobs : 0
      };
    });

    // Calculate summary
    const summary = {
      totalUsers: wageData.length,
      totalDistance: wageData.reduce((sum, data) => sum + data.totalDistance, 0),
      totalJobs: wageData.reduce((sum, data) => sum + data.totalJobs, 0),
      totalCompletedJobs: wageData.reduce((sum, data) => sum + data.completedJobs, 0),
      totalBaseWage: wageData.reduce((sum, data) => sum + data.baseWage, 0),
      totalFuelAllowance: wageData.reduce((sum, data) => sum + data.fuelAllowance, 0),
      totalWage: wageData.reduce((sum, data) => sum + data.totalWage, 0),
      ratePerMile: parseFloat(ratePerMile),
      fuelAllowancePerJob: parseFloat(fuelAllowancePerJob)
    };

    res.json({
      success: true,
      data: wageData,
      summary,
      filters: {
        userId,
        startDate,
        endDate,
        ratePerMile: parseFloat(ratePerMile),
        fuelAllowancePerJob: parseFloat(fuelAllowancePerJob)
      }
    });
  } catch (error) {
    console.error('Get wage report error:', error);
    res.status(500).json({ message: 'Server Error', error: error.message });
  }
});

// @route   GET /api/trueread/jobs/mileage-report
// @desc    Get mileage report for all users (Admin only)
// @access  Private (Admin only)
router.get('/mileage-report', protect, async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Access denied. Admin only.' });
    }

    const { dateRange = 'week' } = req.query;
    
    // Build date filter
    let dateFilter = {};
    const now = new Date();
    
    switch (dateRange) {
      case 'today':
        const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const endOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
        dateFilter = {
          scheduledDate: { $gte: startOfToday, $lt: endOfToday }
        };
        break;
      case 'week':
        const startOfWeek = new Date(now.getFullYear(), now.getMonth(), now.getDate() - now.getDay());
        dateFilter = {
          scheduledDate: { $gte: startOfWeek }
        };
        break;
      case 'month':
        const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
        dateFilter = {
          scheduledDate: { $gte: startOfMonth }
        };
        break;
      // 'all' case - no date filter
    }

    // Get all jobs (not just completed ones) to show comprehensive data
    const jobs = await Job.find({
      ...dateFilter
    })
      .populate('assignedTo', 'firstName lastName username employeeId department')
      .sort({ scheduledDate: -1 });

    // Group by user
    const userMileageMap = new Map();
    
    jobs.forEach(job => {
      const userId = job.assignedTo._id.toString();
      
      if (!userMileageMap.has(userId)) {
        userMileageMap.set(userId, {
          user: job.assignedTo,
          totalDistance: 0,
          totalJobs: 0,
          completedJobs: 0,
          totalBonus: 0, // Total bonus earned (from job.award field)
          jobsWithReading: 0, // Jobs with successful reading
          validNoAccessJobs: 0, // Jobs with valid no access
          jobs: []
        });
      }
      
      const userData = userMileageMap.get(userId);
      
      // Count completed jobs regardless of distance data
      if (job.status === 'completed') {
        userData.completedJobs += 1;
        
        // Add distance if job has distance data
        if (job.distanceTraveled && job.distanceTraveled > 0) {
          userData.totalDistance += job.distanceTraveled;
        }
        
        // Add bonus amount from job.award field (stored when job is completed)
        if (job.award && job.award > 0) {
          userData.totalBonus += job.award;
        }
        
        // Count jobs with reading (successful readings)
        const hasReg1 = (() => {
          if (job.registerValues && Array.isArray(job.registerValues) && job.registerValues.length > 0) {
            const firstRegValue = job.registerValues[0];
            if (firstRegValue != null && firstRegValue !== '' && firstRegValue !== undefined && firstRegValue !== 0) {
              return true;
            }
          }
          if (job.registerIds && Array.isArray(job.registerIds) && job.registerIds.length > 0) {
            const firstRegId = job.registerIds[0];
            if (firstRegId != null && firstRegId !== '' && firstRegId !== undefined) {
              return true;
            }
          }
          if (job.meterReadings) {
            const electric = job.meterReadings.electric;
            const gas = job.meterReadings.gas;
            const water = job.meterReadings.water;
            if ((electric != null && electric !== '' && electric !== undefined) ||
                (gas != null && gas !== '' && gas !== undefined) ||
                (water != null && water !== '' && water !== undefined)) {
              return true;
            }
          }
          return false;
        })();
        
        if (hasReg1) {
          userData.jobsWithReading += 1;
        }
        
        // Count valid no access jobs
        if (job.validNoAccess === true) {
          userData.validNoAccessJobs += 1;
        }
      }
      
      userData.totalJobs += 1;
      userData.jobs.push(job);
    });

    // Convert to array and calculate averages, total miles, and mileage payment
    const mileageRate = 0.35; // £0.35 per mile
    const mileageData = Array.from(userMileageMap.values()).map(data => {
      // Distance is already in miles (base unit)
      const totalMiles = data.totalDistance;
      // Calculate mileage payment
      const mileagePayment = totalMiles * mileageRate;
      
      return {
        ...data,
        totalDistanceMiles: totalMiles, // Distance in miles
        mileagePayment: mileagePayment, // Add payment
        totalBonus: data.totalBonus || 0, // Total bonus earned (from job.award field)
        jobsWithReading: data.jobsWithReading || 0, // Jobs with successful reading
        validNoAccessJobs: data.validNoAccessJobs || 0, // Valid no access jobs
        averageDistancePerJob: data.completedJobs > 0 && data.totalDistance > 0 ? data.totalDistance / data.completedJobs : 0
      };
    });

    // Calculate summary totals
    const totalDistanceMiles = mileageData.reduce((sum, data) => sum + data.totalDistanceMiles, 0);
    const totalMileagePayment = mileageData.reduce((sum, data) => sum + data.mileagePayment, 0);
    const totalBonus = mileageData.reduce((sum, data) => sum + (data.totalBonus || 0), 0);
    const totalJobsWithReading = mileageData.reduce((sum, data) => sum + (data.jobsWithReading || 0), 0);
    const totalValidNoAccessJobs = mileageData.reduce((sum, data) => sum + (data.validNoAccessJobs || 0), 0);

    // Debug logging
    console.log('Mileage Report Debug:');
    console.log('- Total jobs found:', jobs.length);
    console.log('- Jobs by status:', jobs.reduce((acc, job) => {
      acc[job.status] = (acc[job.status] || 0) + 1;
      return acc;
    }, {}));
    console.log('- Users with data:', mileageData.length);
    console.log('- Total distance (miles):', totalDistanceMiles);
    console.log('- Total mileage payment:', totalMileagePayment);
    console.log('- Total bonus earned:', totalBonus);

    res.json({
      success: true,
      data: mileageData,
      summary: {
        totalUsers: mileageData.length,
        totalDistance: totalDistanceMiles, // Distance in miles
        totalDistanceMiles: totalDistanceMiles, // Distance in miles
        totalMileagePayment: totalMileagePayment, // Add total payment
        totalBonus: totalBonus, // Total bonus earned
        totalJobsWithReading: totalJobsWithReading, // Total successful readings
        totalValidNoAccessJobs: totalValidNoAccessJobs, // Total valid no access jobs
        totalJobs: mileageData.reduce((sum, data) => sum + data.totalJobs, 0),
        totalCompletedJobs: mileageData.reduce((sum, data) => sum + data.completedJobs, 0),
        mileageRate: mileageRate // Include rate for reference
      }
    });
  } catch (error) {
    console.error('Get mileage report error:', error);
    res.status(500).json({ message: 'Server Error', error: error.message });
  }
});

// @route   GET /api/trueread/jobs/export/csv
// @desc    Export completed jobs and their meter readings as CSV
// @access  Private
router.get('/export/csv', protect, async (req, res) => {
  try {
    const query = { status: 'completed' };

    if (req.user.role === 'meter_reader') {
      if (req.query.assignedTo && req.query.assignedTo !== req.user.id) {
        return res.status(403).json({ message: 'Access denied' });
      }
      query.assignedTo = req.user.id;
    } else if (req.query.assignedTo) {
      if (!mongoose.Types.ObjectId.isValid(req.query.assignedTo)) {
        return res.status(400).json({ message: 'Invalid operative ID' });
      }
      query.assignedTo = req.query.assignedTo;
    }

    const jobs = await Job.find(query)
      .populate('house', 'address postcode city county meterLocation')
      .populate('assignedTo', 'firstName lastName username employeeId')
      .sort({ completedDate: -1 })
      .lean();
    const readings = jobs.length > 0
      ? await MeterReading.find({ jobId: { $in: jobs.map((job) => job._id) } })
        .populate('meterReader', 'firstName lastName employeeId')
        .sort({ readingDate: 1 })
        .lean()
      : [];
    const readingsByJob = new Map();

    for (const reading of readings) {
      const jobId = String(reading.jobId);
      const jobReadings = readingsByJob.get(jobId) || [];
      jobReadings.push(reading);
      readingsByJob.set(jobId, jobReadings);
    }

    const csv = createCompletedReadingsCsv(jobs, readingsByJob);
    const dateStamp = new Date().toISOString().slice(0, 10);
    res
      .status(200)
      .set({
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="trueread-completed-readings-${dateStamp}.csv"`,
        'Cache-Control': 'private, no-store',
      })
      .send(csv);
  } catch (error) {
    console.error('Export completed readings CSV error:', error);
    res.status(500).json({ message: 'Could not export completed readings' });
  }
});

// @route   GET /api/trueread/jobs/:id
// @desc    Get a single job
// @access  Private
router.get('/:id', protect, async (req, res) => {
  try {
    // Check if the id is a valid ObjectId format (24 hex characters)
    if (!/^[0-9a-fA-F]{24}$/.test(req.params.id)) {
      return res.status(400).json({ message: 'Invalid job ID format' });
    }

    const job = await Job.findById(req.params.id)
      .populate('house', 'address postcode city county latitude longitude meterType meterLocation')
      .populate('assignedTo', 'firstName lastName username employeeId department');

    if (!job) {
      return res.status(404).json({ message: 'Job not found' });
    }

    // If user is meter_reader, only show their jobs
    if (req.user.role === 'meter_reader' && job.assignedTo._id.toString() !== req.user.id) {
      return res.status(403).json({ message: 'Access denied' });
    }

    // Ensure photos are properly formatted
    const jobObj = job.toObject();
    if (!jobObj.photos || !Array.isArray(jobObj.photos)) {
      jobObj.photos = [];
    }
    if (!jobObj.meterPhotos || !Array.isArray(jobObj.meterPhotos)) {
      jobObj.meterPhotos = [];
    }
    
    // If meterPhotos exist but photos array is empty, populate photos from meterPhotos
    if (jobObj.meterPhotos.length > 0 && jobObj.photos.length === 0) {
      jobObj.photos = jobObj.meterPhotos
        .map((mp) => mp.photoUrl)
        .filter((url) => url && url.trim() !== '');
    }

    res.json(jobObj);
  } catch (error) {
    console.error('Get job error:', error);
    res.status(500).json({ message: 'Server Error', error: error.message });
  }
});

// @route   PUT /api/trueread/jobs/:id
// @desc    Update a job
// @access  Private
router.put('/:id', protect, async (req, res) => {
  try {
    const job = await Job.findById(req.params.id);

    if (!job) {
      return res.status(404).json({ message: 'Job not found' });
    }

    // If user is meter_reader, only allow updating their own jobs
    if (req.user.role === 'meter_reader' && job.assignedTo.toString() !== req.user.id) {
      return res.status(403).json({ message: 'Access denied' });
    }

    const updatedJob = await Job.findByIdAndUpdate(
      req.params.id,
      req.body,
      { new: true }
    )
      .populate('house', 'address postcode city county latitude longitude meterType meterLocation')
      .populate('assignedTo', 'firstName lastName username employeeId department');

    res.json(updatedJob);
    
    // Emit WebSocket event for job update
    if (global.io) {
      global.io.to('admin_room').emit('jobUpdate', {
        type: 'jobUpdated',
        job: updatedJob,
        timestamp: new Date()
      });
      
      // Also emit to the specific user's room
      global.io.to(`user_${updatedJob.assignedTo._id}`).emit('jobUpdate', {
        type: 'jobUpdated',
        job: updatedJob,
        timestamp: new Date()
      });
    }
  } catch (error) {
    console.error('Update job error:', error);
    res.status(500).json({ message: 'Server Error', error: error.message });
  }
});

// @route   PUT /api/trueread/jobs/:id/complete
// @desc    Complete a job with location and distance data
// @access  Private
router.put('/:id/complete', protect, async (req, res) => {
  try {
    // Log incoming request data for debugging
    console.log('📥 Job completion request received:', {
      jobId: req.params.id,
      bodyKeys: Object.keys(req.body),
      hasPhotos: !!req.body.photos,
      photosValue: req.body.photos,
      hasPhotoUrls: !!req.body.photoUrls,
      photoUrlsValue: req.body.photoUrls,
      photosType: typeof req.body.photos,
      photosIsArray: Array.isArray(req.body.photos)
    });

    const { 
      status = 'completed', 
      meterReadings, 
      photos, 
      photoUrls, // Also accept photoUrls for compatibility
      location, 
      distanceTraveled,
      startLocation,
      endLocation,
      locationHistory,
      notes,
      risk,
      mInspec,
      numRegisters,
      registerIds,
      registerValues,
      validNoAccess,
      noAccessReason,
      customerRead
    } = req.body;

    let normalizedPinnedLocation = null;
    if (req.body.pinnedLocation != null) {
      try {
        normalizedPinnedLocation = normalizePinnedLocation(req.body.pinnedLocation);
      } catch (error) {
        return res.status(400).json({ message: error.message });
      }
    }

    const job = await Job.findById(req.params.id);
    
    if (!job) {
      return res.status(404).json({ message: 'Job not found' });
    }

    // Check if user is assigned to this job or is admin
    if (job.assignedTo.toString() !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Not authorized to complete this job' });
    }

    // Enforce sequential job completion - can only complete jobs in order
    // This applies to all meter readers
    if (req.user.role === 'meter_reader' && job.sequenceNumber !== null) {
      const scheduledDate = job.scheduledDate ? new Date(job.scheduledDate) : new Date();
      const startOfDay = new Date(scheduledDate.getFullYear(), scheduledDate.getMonth(), scheduledDate.getDate());
      const endOfDay = new Date(scheduledDate.getFullYear(), scheduledDate.getMonth(), scheduledDate.getDate() + 1);
      
      // Find any pending or in_progress job with a lower sequence number for the same scheduled date
      const earlierPendingJob = await Job.findOne({
        assignedTo: req.user._id,
        status: { $in: ['pending', 'in_progress'] },
        scheduledDate: {
          $gte: startOfDay,
          $lt: endOfDay
        },
        sequenceNumber: { $lt: job.sequenceNumber, $ne: null }
      }).sort({ sequenceNumber: 1 });

      if (earlierPendingJob) {
        return res.status(400).json({ 
          message: `You cannot skip jobs in the sequence. Please complete job ${earlierPendingJob.jobId || `#${earlierPendingJob.sequenceNumber}`} first before completing job ${job.jobId || `#${job.sequenceNumber}`}.`,
          nextJobId: earlierPendingJob._id,
          nextJobDisplayId: earlierPendingJob.jobId || `#${earlierPendingJob.sequenceNumber}`,
          nextSequenceNumber: earlierPendingJob.sequenceNumber,
          currentJobDisplayId: job.jobId || `#${job.sequenceNumber}`
        });
      }
    }

    // Get user's employeeId
    const user = await require('../models/user.model').findById(req.user.id);
    const employeeId = user?.employeeId || '';

    // Calculate distance if start and end locations are provided
    let calculatedDistance = distanceTraveled || 0;
    if (startLocation && endLocation && !distanceTraveled) {
      calculatedDistance = calculateDistance(
        startLocation.latitude, startLocation.longitude,
        endLocation.latitude, endLocation.longitude
      );
    }

    // Calculate points based on completion type
    // Formula: 
    // - If Reg1 (registerValues[0] or registerIds[0]) is filled = 1 point
    // - If Reg1 is NOT filled AND validNoAccess reason is selected = 0.5 points
    let points = 0;
    let isValidNoAccess = false;
    
    // Valid no access reasons list
    const validNoAccessReasons = [
      'Property locked - no key access',
      'Dog on property - safety concern',
      'Occupant not home - appointment required',
      'Meter location inaccessible',
      'Property under construction',
      'Hazardous conditions present',
      'Permission denied by occupant',
      'Meter damaged - requires repair first',
    ];

    // Check if Reg1 is filled (first register value or first register ID)
    const hasReg1 = (() => {
      // Check if registerValues array has at least one non-empty value
      if (registerValues && Array.isArray(registerValues) && registerValues.length > 0) {
        const firstRegValue = registerValues[0];
        if (firstRegValue != null && firstRegValue !== '' && firstRegValue !== undefined && firstRegValue !== 0) {
          return true;
        }
      }
      // Check if registerIds array has at least one non-empty ID
      if (registerIds && Array.isArray(registerIds) && registerIds.length > 0) {
        const firstRegId = registerIds[0];
        if (firstRegId != null && firstRegId !== '' && firstRegId !== undefined) {
          return true;
        }
      }
      // Also check traditional meter readings format
      if (meterReadings) {
        const electric = meterReadings.electric;
        const gas = meterReadings.gas;
        const water = meterReadings.water;
        if ((electric != null && electric !== '' && electric !== undefined) ||
            (gas != null && gas !== '' && gas !== undefined) ||
            (water != null && water !== '' && water !== undefined)) {
          return true;
        }
      }
      return false;
    })();

    // Check if ANY "No Access Status" option is selected (customerRead field)
    // The mobile app sends customerRead when any no access option is selected
    const hasNoAccessStatus = req.body.customerRead && 
                              req.body.customerRead !== '' && 
                              req.body.customerRead !== null &&
                              req.body.customerRead !== undefined;

    // Calculate points and awards based on formula
    let award = 0; // Award in pounds (£)
    if (hasReg1) {
      // Reg1 is filled = 1 point and £0.5 award
      points = 1;
      award = 0.50; // £0.5 for successful reading
      isValidNoAccess = false;
    } else if (hasNoAccessStatus) {
      // Reg1 is NOT filled AND any No Access Status option selected = 0.5 points and £0.15 award
      points = 0.5;
      award = 0.15; // £0.15 for No Access
      isValidNoAccess = true;
      // Set noAccessReason if provided, otherwise use customerRead as reason
      if (!noAccessReason && req.body.customerRead) {
        noAccessReason = req.body.customerRead;
      }
    } else {
      // No Reg1 and no no access status = 0 points and £0 award
      points = 0;
      award = 0;
      isValidNoAccess = false;
    }
    
    // Log for debugging
    console.log('Points and Award calculation:', {
      points,
      award,
      hasMeterReadings: !!meterReadings,
      electric: meterReadings?.electric,
      gas: meterReadings?.gas,
      water: meterReadings?.water,
      registerValues: registerValues,
      hasRegisterValues: registerValues && Array.isArray(registerValues) && registerValues.length > 0,
      hasReg1,
      customerRead,
      validNoAccess: isValidNoAccess,
      noAccessReason
    });

    // Process photos - ensure they're stored in both photos array and meterPhotos array
    // Accept both 'photos' and 'photoUrls' for compatibility
    // Also check if photos are nested inside meterReadings object
    let photosFromMeterReadings = [];
    if (meterReadings && typeof meterReadings === 'object' && !Array.isArray(meterReadings)) {
      // Check for photos in meterReadings
      if (meterReadings.photos) {
        if (Array.isArray(meterReadings.photos)) {
          photosFromMeterReadings = meterReadings.photos.filter(p => p && String(p).trim() !== '');
          console.log('📸 Found photos in meterReadings.photos:', {
            count: photosFromMeterReadings.length,
            photos: photosFromMeterReadings
          });
        } else if (typeof meterReadings.photos === 'string' && meterReadings.photos.trim() !== '') {
          // Handle single photo string
          photosFromMeterReadings = [meterReadings.photos];
          console.log('📸 Found single photo in meterReadings.photos:', meterReadings.photos);
        }
      }
    } else if (Array.isArray(meterReadings)) {
      // Also check if meterReadings itself is an array (unlikely but possible)
      const photosInArray = meterReadings.find(mr => mr && mr.photos);
      if (photosInArray && Array.isArray(photosInArray.photos)) {
        photosFromMeterReadings = photosInArray.photos.filter(p => p && String(p).trim() !== '');
        console.log('📸 Found photos in meterReadings array:', {
          count: photosFromMeterReadings.length,
          photos: photosFromMeterReadings
        });
      }
    }
    
    // Combine all possible photo sources
    const incomingPhotos = uniquePhotoUrls(photos, photoUrls, photosFromMeterReadings).slice(0, 2);
    
    console.log('🔍 All photo sources combined:', {
      photos: photos,
      photosType: typeof photos,
      photosIsArray: Array.isArray(photos),
      photoUrls: photoUrls,
      photoUrlsType: typeof photoUrls,
      photoUrlsIsArray: Array.isArray(photoUrls),
      photosFromMeterReadings: photosFromMeterReadings,
      incomingPhotos: incomingPhotos,
      incomingPhotosCount: incomingPhotos.length,
      incomingPhotosDetails: incomingPhotos.map((p, i) => ({
        index: i,
        value: p,
        type: typeof p,
        length: String(p).length,
        preview: String(p).substring(0, 50)
      }))
    });
    let processedPhotos = [];
    let processedMeterPhotos = [];
    
    if (incomingPhotos && Array.isArray(incomingPhotos) && incomingPhotos.length > 0) {
      console.log('🔍 Processing incoming photos:', {
        count: incomingPhotos.length,
        photos: incomingPhotos,
        types: incomingPhotos.map(p => typeof p)
      });
      
      // Filter out empty strings and ensure all URLs are valid
      // Accept Cloudinary URLs, HTTP URLs, local paths, or any non-empty string that looks like a URL
      processedPhotos = incomingPhotos.filter((p, index) => {
        if (!p) {
          console.log(`  ❌ Photo ${index + 1}: null/undefined`);
          return false;
        }
        if (typeof p !== 'string') {
          console.log(`  ⚠️ Photo ${index + 1}: not a string, converting. Type: ${typeof p}, value:`, p);
          // Try to convert to string
          const stringValue = String(p);
          if (stringValue && stringValue.trim() !== '') {
            p = stringValue;
          } else {
            return false;
          }
        }
        const trimmed = p.trim();
        if (trimmed === '') {
          console.log(`  ❌ Photo ${index + 1}: empty string`);
          return false;
        }
        // More lenient validation - accept any non-empty string that looks like it could be a URL
        // Cloudinary URLs, HTTP/HTTPS URLs, local paths, or any string with / in it
        const isValid = trimmed.startsWith('https://') || 
                        trimmed.startsWith('http://') || 
                        trimmed.startsWith('/uploads/') ||
                        trimmed.startsWith('/') ||
                        trimmed.includes('/') ||
                        trimmed.includes('.jpg') ||
                        trimmed.includes('.jpeg') ||
                        trimmed.includes('.png') ||
                        trimmed.includes('cloudinary') ||
                        trimmed.length > 10; // Accept any string longer than 10 chars as potential URL
        
        if (!isValid) {
          console.log(`  ❌ Photo ${index + 1}: invalid URL format:`, trimmed);
        } else {
          console.log(`  ✅ Photo ${index + 1}: accepted URL:`, trimmed.substring(0, 80) + (trimmed.length > 80 ? '...' : ''));
        }
        return isValid;
      });
      
      console.log('📊 Photo processing result:', {
        received: incomingPhotos.length,
        valid: processedPhotos.length,
        invalid: incomingPhotos.length - processedPhotos.length
      });
      
      // Also create meterPhotos entries for better organization
      // If we have registerIds and registerValues, match them with photos
      // Also check if meterSerialNumber is available from meterReadings or job data
      processedMeterPhotos = processedPhotos.map((photoUrl, index) => {
        // Try to get serial number from registerIds, meterReadings, or job data
        let serialNumber = '';
        if (registerIds && registerIds[index]) {
          serialNumber = registerIds[index];
        } else if (meterReadings?.meterSerialNumber) {
          serialNumber = meterReadings.meterSerialNumber;
        } else if (job.meterSerialNumber) {
          serialNumber = job.meterSerialNumber;
        }
        
        // Try to get reading from registerValues or meterReadings
        let reading = null;
        if (registerValues && registerValues[index] != null) {
          reading = registerValues[index];
        } else if (meterReadings) {
          // Try electric, gas, or water reading (standard format)
          reading = meterReadings.electric || meterReadings.gas || meterReadings.water || null;
          // Also check if meterReadings is in the mobile app format (with register values)
          if (!reading && meterReadings.registerValues && meterReadings.registerValues[index]) {
            reading = meterReadings.registerValues[index];
          }
        }
        
        const meterPhoto = {
          meterType: job.jobType || 'meter', // Use job type if available
          photoUrl: photoUrl,
          serialNumber: serialNumber,
          reading: reading,
          timestamp: new Date()
        };
        return meterPhoto;
      });
      
      // If job already has meterPhotos, merge them (don't overwrite)
      if (job.meterPhotos && Array.isArray(job.meterPhotos) && job.meterPhotos.length > 0) {
        const seenUrls = new Set();
        processedMeterPhotos = [...job.meterPhotos, ...processedMeterPhotos].filter((meterPhoto) => {
          const url = meterPhoto?.photoUrl?.trim();
          if (!url || seenUrls.has(url)) return false;
          seenUrls.add(url);
          return true;
        });
      }
    } else if (job.meterPhotos && Array.isArray(job.meterPhotos) && job.meterPhotos.length > 0) {
      // If no new photos but existing meterPhotos, keep them and extract URLs for photos array
      const seenUrls = new Set();
      processedMeterPhotos = job.meterPhotos.filter((meterPhoto) => {
        const url = meterPhoto?.photoUrl?.trim();
        if (!url || seenUrls.has(url)) return false;
        seenUrls.add(url);
        return true;
      });
      processedPhotos = uniquePhotoUrls(processedMeterPhotos.map(mp => mp.photoUrl));
    } else if (job.photos && Array.isArray(job.photos) && job.photos.length > 0) {
      // If no new photos but existing photos, keep them
      processedPhotos = uniquePhotoUrls(job.photos);
    }

    // Build updateData - photos will be added after processing
    const updateData = {
      status,
      completedDate: new Date(),
      employeeId,
      points,
      award, // Save award amount
      validNoAccess: isValidNoAccess,
      ...(noAccessReason && { noAccessReason }),
      ...(meterReadings && { meterReadings }),
      ...(location && { location }),
      ...(normalizedPinnedLocation && { pinnedLocation: normalizedPinnedLocation }),
      ...(distanceTraveled && { distanceTraveled: calculatedDistance }),
      ...(startLocation && { startLocation }),
      ...(endLocation && { endLocation }),
      ...(locationHistory && { locationHistory }),
      ...(notes && { notes }),
      ...(typeof risk === 'boolean' && { risk }),
      ...(typeof mInspec === 'boolean' && { mInspec }),
      ...(typeof numRegisters === 'number' && { numRegisters }),
      ...(Array.isArray(registerIds) && registerIds.length > 0 && { registerIds }),
      ...(Array.isArray(registerValues) && registerValues.length > 0 && { registerValues }),
      ...(customerRead && { customerRead })
    };
    
    // IMPORTANT: Photos and meterPhotos will be added to updateData after processing
    
    // Debug logging for photos
    console.log('Job completion - Photo data:', {
      receivedPhotos: photos,
      receivedPhotoUrls: photoUrls,
      incomingPhotos: incomingPhotos,
      processedPhotos: processedPhotos,
      processedMeterPhotos: processedMeterPhotos,
      processedPhotosCount: processedPhotos.length,
      processedMeterPhotosCount: processedMeterPhotos.length,
      jobId: req.params.id,
      registerIds: registerIds,
      registerValues: registerValues,
      meterReadings: meterReadings,
      willSavePhotos: processedPhotos.length > 0,
      willSaveMeterPhotos: processedMeterPhotos.length > 0
    });
    
    // CRITICAL: Always save photos if we have any - don't lose them!
    // Priority: processedPhotos > incomingPhotos > existing photos
    if (processedPhotos.length > 0) {
      // We have valid processed photos - save them
      updateData.photos = processedPhotos;
      console.log('✅ Saving processed photos to database:', {
        count: processedPhotos.length,
        urls: processedPhotos
      });
    } else if (incomingPhotos.length > 0) {
      // We have incoming photos but they were filtered out - save them anyway as fallback
      // This ensures we don't lose photos due to validation issues
      const cleanedPhotos = incomingPhotos
        .map(p => String(p).trim())
        .filter(p => p !== '' && p !== 'null' && p !== 'undefined');
      
      if (cleanedPhotos.length > 0) {
        updateData.photos = cleanedPhotos;
        console.log('⚠️ Saving incoming photos (bypassed validation as fallback):', {
          count: cleanedPhotos.length,
          urls: cleanedPhotos
        });
      } else {
        console.log('⚠️ All incoming photos were empty/null after cleaning');
      }
    }
    
    // IMPORTANT: Only set photos if we actually have photos to save
    // Don't save empty arrays - this would clear existing photos
    // If updateData.photos is still undefined, it means no photos were provided
    // In that case, don't set it - MongoDB will keep existing photos (if any)
    if (updateData.photos === undefined) {
      console.log('ℹ️ No photos to save - will keep existing photos in database (if any)');
      // Don't set updateData.photos - this preserves existing photos
      // Only set it if we explicitly want to clear photos (which we don't do here)
    }
    
    // Always save meterPhotos if we have processed meterPhotos
    if (processedMeterPhotos.length > 0) {
      updateData.meterPhotos = processedMeterPhotos;
      console.log('✅ Saving meterPhotos to database:', {
        count: processedMeterPhotos.length,
        photos: processedMeterPhotos.map(mp => ({
          url: mp.photoUrl,
          type: mp.meterType,
          serial: mp.serialNumber
        }))
      });
    }

    // Log what we're about to save
    console.log('📝 Updating job with data:', {
      hasPhotos: !!updateData.photos,
      photosCount: updateData.photos?.length || 0,
      hasMeterPhotos: !!updateData.meterPhotos,
      meterPhotosCount: updateData.meterPhotos?.length || 0,
      updateDataKeys: Object.keys(updateData)
    });

    // Ensure photos are always included in updateData if they were provided
    // This is critical - we must save photos even if validation is strict
    console.log('💾 Final update data before save:', {
      hasPhotos: !!updateData.photos,
      photosCount: updateData.photos?.length || 0,
      photosValue: updateData.photos,
      hasMeterPhotos: !!updateData.meterPhotos,
      meterPhotosCount: updateData.meterPhotos?.length || 0,
      allKeys: Object.keys(updateData)
    });

    const updatedJob = await Job.findByIdAndUpdate(
      req.params.id,
      updateData,
      { new: true, runValidators: true }
    )
      .populate('assignedTo', 'firstName lastName username employeeId department')
      .populate('house', 'address postcode city county latitude longitude meterType meterLocation');

    let locationWarning;
    if (normalizedPinnedLocation) {
      try {
        locationWarning = await savePinnedLocationForFutureJobs(job, normalizedPinnedLocation);
      } catch (error) {
        console.error('Job completed, but the pinned meter location could not be saved for future visits:', error);
        locationWarning = 'The job was completed, but the pinned location could not be saved for future visits.';
      }
    }

    // Verify photos were saved
    if (updatedJob) {
      console.log('✅ Job updated. Photos in database:', {
        photosCount: updatedJob.photos?.length || 0,
        meterPhotosCount: updatedJob.meterPhotos?.length || 0,
        photos: updatedJob.photos,
        meterPhotos: updatedJob.meterPhotos?.map(mp => ({ url: mp.photoUrl, type: mp.meterType }))
      });
    }

    // Update user's jobsCompleted count and weekly performance
    if (status === 'completed' && job.status !== 'completed') {
      const User = require('../models/user.model');
      const assignedUser = await User.findById(job.assignedTo);
      if (assignedUser) {
        // Increment jobs completed
        assignedUser.jobsCompleted = (assignedUser.jobsCompleted || 0) + 1;
        
        // Calculate weekly performance (completion rate for last 7 days)
        const weekAgo = new Date();
        weekAgo.setDate(weekAgo.getDate() - 7);
        const weekJobs = await Job.find({
          assignedTo: assignedUser._id,
          scheduledDate: { $gte: weekAgo }
        });
        const weekCompleted = weekJobs.filter(j => j.status === 'completed').length;
        const weekTotal = weekJobs.length;
        assignedUser.weeklyPerformance = weekTotal > 0 ? Math.round((weekCompleted / weekTotal) * 100) : 0;
        
        await assignedUser.save();
      }
    }

    // Emit WebSocket events for real-time updates
    if (global.io) {
      global.io.to('admin_room').emit('jobUpdate', {
        type: 'job_completed',
        job: updatedJob,
        userId: req.user.id
      });
      
      global.io.to('admin_room').emit('mileageUpdate', {
        type: 'mileage_updated',
        job: updatedJob,
        userId: req.user.id
      });
      
      // If this was the user's last job for today, send an automatic mileage message
      try {
        const today = new Date();
        const startOfDay = new Date(today.getFullYear(), today.getMonth(), today.getDate());
        const endOfDay = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
        // Check for remaining jobs assigned to this user (not completed yet)
        // Count ALL jobs assigned to the user, regardless of scheduledDate
        // This ensures we count jobs that were uploaded/assigned today
        const remaining = await Job.countDocuments({
          assignedTo: req.user._id,
          status: { $ne: 'completed' },
          _id: { $ne: req.params.id } // Explicitly exclude the current job
        });
        
        console.log('📊 Job completion check:', {
          userId: req.user._id,
          jobId: req.params.id,
          remainingJobs: remaining,
          dateRange: { startOfDay, endOfDay }
        });
        
        // Only send report if this is truly the last job (remaining === 0)
        if (remaining === 0) {
          console.log('✅ Last job completed - preparing mileage report');
          
          // Count total jobs assigned to this user (all jobs, not just scheduled today)
          // This ensures we count all jobs that were uploaded/assigned, regardless of date
          const totalAssignedJobs = await Job.countDocuments({
            assignedTo: req.user._id
          });
          
          // Count jobs completed today
          const totalCompletedToday = await Job.countDocuments({
            assignedTo: req.user._id,
            completedDate: { $gte: startOfDay, $lt: endOfDay },
            status: 'completed'
          });
          
          console.log('📊 Job completion verification:', {
            totalAssigned: totalAssignedJobs,
            totalCompletedToday: totalCompletedToday,
            allJobsCompleted: remaining === 0
          });
          
          // Only proceed if there are no remaining incomplete jobs
          // This means all assigned jobs have been completed
          if (remaining === 0 && totalCompletedToday > 0) {
            // Use completedDate instead of scheduledDate to find jobs completed today
            const completedToday = await Job.find({
              assignedTo: req.user._id,
              completedDate: { $gte: startOfDay, $lt: endOfDay },
              status: 'completed'
            });
          
          // Calculate statistics
          // Distance is already in miles (base unit)
          const totalMiles = completedToday.reduce((sum, j) => sum + (j.distanceTraveled || 0), 0);
          // Convert miles to kilometers (1 mile = 1.60934 km)
          const totalKm = totalMiles * 1.60934;
          
          // Jobs completed successfully (with Reg1 filled - registerValues[0] or registerIds[0])
          const jobsWithReading = completedToday.filter(j => {
            // Check if Reg1 is filled (first register value or first register ID)
            if (j.registerValues && Array.isArray(j.registerValues) && j.registerValues.length > 0) {
              const firstRegValue = j.registerValues[0];
              if (firstRegValue != null && firstRegValue !== '' && firstRegValue !== undefined && firstRegValue !== 0) {
                return true;
              }
            }
            if (j.registerIds && Array.isArray(j.registerIds) && j.registerIds.length > 0) {
              const firstRegId = j.registerIds[0];
              if (firstRegId != null && firstRegId !== '' && firstRegId !== undefined) {
                return true;
              }
            }
            // Also check for meter readings in standard format (electric, gas, water)
            if (j.meterReadings) {
              const electric = j.meterReadings.electric;
              const gas = j.meterReadings.gas;
              const water = j.meterReadings.water;
              if ((electric != null && electric !== '' && electric !== undefined) ||
                  (gas != null && gas !== '' && gas !== undefined) ||
                  (water != null && water !== '' && water !== undefined)) {
                return true;
              }
            }
            return false;
          }).length;
          
          // Valid No Access jobs completed
          const validNoAccessJobs = completedToday.filter(j => j.validNoAccess === true).length;
          
          // Calculate points - use saved points from jobs (already calculated correctly when job completed)
          // Points formula:
          // - Reg1 filled = 1 point
          // - Reg1 NOT filled AND validNoAccess = 0.5 points
          const pointsFromJobs = completedToday
            .filter(j => j.validNoAccess !== true) // Jobs with Reg1 filled
            .reduce((sum, j) => {
              // Use saved points (should be 1 if Reg1 was filled)
              return sum + (j.points || 0);
            }, 0);
          
          const pointsFromNoAccess = completedToday
            .filter(j => j.validNoAccess === true) // Jobs with valid no access (Reg1 not filled)
            .reduce((sum, j) => {
              // Use saved points (should be 0.5 if validNoAccess was true)
              return sum + (j.points || 0);
            }, 0);
          
          const totalPoints = pointsFromJobs + pointsFromNoAccess;
          
          // Calculate mileage payment (£0.35 per mile)
          const mileageRate = 0.35; // £0.35 per mile
          const mileagePayment = totalMiles * mileageRate;
          
          // Re-fetch completed jobs to ensure we have the latest points data
          // Use completedDate instead of scheduledDate to find jobs completed today
          const completedJobsWithPoints = await Job.find({
            assignedTo: req.user._id,
            completedDate: { $gte: startOfDay, $lt: endOfDay },
            status: 'completed'
          }).select('points validNoAccess meterReadings registerValues registerIds customerRead distanceTraveled');
          
          // Recalculate points based on saved points in database
          // Points are already calculated correctly when job is completed:
          // - Reg1 filled = 1 point
          // - Reg1 NOT filled AND any No Access Status selected = 0.5 points
          const freshPointsFromJobs = completedJobsWithPoints
            .filter(j => j.validNoAccess !== true) // Jobs with Reg1 filled (successful readings)
            .reduce((sum, j) => {
              // Use saved points (should be 1 if Reg1 was filled)
              return sum + (j.points || 0);
            }, 0);
          
          const freshPointsFromNoAccess = completedJobsWithPoints
            .filter(j => j.validNoAccess === true) // Jobs with any No Access Status (Reg1 not filled)
            .reduce((sum, j) => {
              // Use saved points (should be 0.5 if any No Access Status was selected)
              return sum + (j.points || 0);
            }, 0);
          
          const freshTotalPoints = freshPointsFromJobs + freshPointsFromNoAccess;
          
          // Calculate bonuses: £0.5 for successful reading, £0.15 for No Access
          const bonusPerSuccessfulReading = 0.50; // £0.5 per successful reading
          const bonusPerNoAccess = 0.15; // £0.15 per No Access
          const totalBonusFromJobs = jobsWithReading * bonusPerSuccessfulReading;
          const totalBonusFromNoAccess = validNoAccessJobs * bonusPerNoAccess;
          const totalBonusEarned = totalBonusFromJobs + totalBonusFromNoAccess;
          
          const dateStr = `${today.getDate().toString().padStart(2, '0')}/${(today.getMonth()+1).toString().padStart(2, '0')}/${today.getFullYear()}`;
          const operativeName = `${req.user.firstName || ''} ${req.user.lastName || ''}`.trim() || req.user.username;
          const operativeId = req.user.employeeId || 'N/A';
          
          const title = 'Daily Mileage & Performance Report';
          const body = `Daily Report for ${dateStr}:\n\n` +
            `📊 Total Mileage: ${totalMiles.toFixed(2)} miles\n` +
            `✅ Jobs Completed: ${jobsWithReading} (with meter reading)\n` +
            `🚫 Valid No Access: ${validNoAccessJobs}\n` +
            `⭐ Points from Completed Jobs: ${freshPointsFromJobs}\n` +
            `⭐ Points from Valid No Access: ${freshPointsFromNoAccess}\n` +
            `🎯 Total Points Earned: ${freshTotalPoints}\n\n` +
            `💰 Bonus from Successful Readings: £${totalBonusFromJobs.toFixed(2)} (${jobsWithReading} × £${bonusPerSuccessfulReading.toFixed(2)})\n` +
            `💰 Bonus from No Access: £${totalBonusFromNoAccess.toFixed(2)} (${validNoAccessJobs} × £${bonusPerNoAccess.toFixed(2)})\n` +
            `💵 Total Bonus Earned: £${totalBonusEarned.toFixed(2)}\n\n` +
            `💰 Mileage Payment: £${mileagePayment.toFixed(2)} (${totalMiles.toFixed(2)} miles × £0.35)`;
          
          const Message = require('../models/message.model');
          
          // Check if a daily report message already exists for today to prevent duplicates
          const existingMessage = await Message.findOne({
            recipient: req.user.id,
            'meta.reportType': 'daily_mileage_performance',
            'meta.date': dateStr,
            createdAt: { $gte: startOfDay, $lt: endOfDay }
          });
          
          console.log('📧 Mileage report check:', {
            userId: req.user.id,
            dateStr,
            existingMessage: existingMessage ? existingMessage._id : null,
            willCreate: !existingMessage
          });
          
          // Only create message if one doesn't already exist for today
          if (!existingMessage) {
            console.log('📧 Creating new mileage report message');
            // Create message and send ONLY to operative (NOT to admin)
            const msg = await Message.create({ 
              recipient: req.user.id, // Only sent to operative
              title, 
              body, 
              meta: { 
                date: dateStr, 
                totalKm, 
                totalMiles, 
                jobCount: completedToday.length,
                jobsWithReading,
                validNoAccessJobs,
                pointsFromJobs: freshPointsFromJobs,
                pointsFromNoAccess: freshPointsFromNoAccess,
                totalPoints: freshTotalPoints,
                bonusFromJobs: totalBonusFromJobs,
                bonusFromNoAccess: totalBonusFromNoAccess,
                totalBonusEarned: totalBonusEarned,
                mileagePayment,
                mileageRate: 0.35, // Store rate for reference
                reportType: 'daily_mileage_performance', // Identify report type
                operativeName: operativeName,
                operativeId: operativeId
              } 
            });
            // Send notification ONLY to operative (admin does NOT receive copies)
            global.io.to(`user_${req.user.id}`).emit('message', { type: 'new_message', message: msg });
            console.log('✅ Daily mileage report message sent to operative');
          } else {
            console.log('ℹ️ Daily mileage report message already exists for today, skipping duplicate');
          }
          } else {
            console.log('⚠️ Not all jobs completed yet - skipping mileage report');
            console.log(`   Total Assigned: ${totalAssignedJobs}, Completed Today: ${totalCompletedToday}, Remaining: ${remaining}`);
          }
        }
      } catch (e) {
        console.error('Auto mileage message error:', e.message);
      }
    }

    res.json({
      success: true,
      job: updatedJob,
      message: 'Job completed successfully',
      ...(locationWarning && { locationWarning })
    });
  } catch (error) {
    console.error('Complete job error:', error);
    res.status(500).json({ message: 'Server Error', error: error.message });
  }
});

// @route   POST /api/trueread/jobs/:id/start
// @desc    Start a job with location tracking
// @access  Private (Meter readers only)
router.post('/:id/start', protect, async (req, res) => {
  try {
    if (req.user.role !== 'meter_reader') {
      return res.status(403).json({ message: 'Access denied. Meter readers only.' });
    }

    const job = await Job.findById(req.params.id);

    if (!job) {
      return res.status(404).json({ message: 'Job not found' });
    }

    // Check if job is assigned to current user
    if (job.assignedTo.toString() !== req.user.id) {
      return res.status(403).json({ message: 'Access denied. Job not assigned to you.' });
    }

    // Check if job is in pending status
    if (job.status !== 'pending') {
      return res.status(400).json({ message: 'Job is not in pending status' });
    }

    // STRICT ENFORCEMENT: Enforce sequential job starting - can only start jobs in order
    // Check if there are any jobs with sequence numbers
    const scheduledDate = job.scheduledDate ? new Date(job.scheduledDate) : new Date();
    const startOfDay = new Date(scheduledDate.getFullYear(), scheduledDate.getMonth(), scheduledDate.getDate());
    const endOfDay = new Date(scheduledDate.getFullYear(), scheduledDate.getMonth(), scheduledDate.getDate() + 1);
    
    // Find the lowest sequence number job that is still pending for this date
    const firstPendingJob = await Job.findOne({
      assignedTo: req.user._id,
      status: 'pending',
      scheduledDate: {
        $gte: startOfDay,
        $lt: endOfDay
      },
      sequenceNumber: { $ne: null }
    }).sort({ sequenceNumber: 1 });

    // If there's a job with a lower sequence number, enforce starting that one first
    if (firstPendingJob && job.sequenceNumber !== null && firstPendingJob.sequenceNumber < job.sequenceNumber) {
      return res.status(400).json({ 
        message: `You must start jobs in sequence. Please start job ${firstPendingJob.jobId || `#${firstPendingJob.sequenceNumber}`} first before starting job ${job.jobId || `#${job.sequenceNumber}`}.`,
        nextJobId: firstPendingJob._id,
        nextJobDisplayId: firstPendingJob.jobId || `#${firstPendingJob.sequenceNumber}`,
        nextSequenceNumber: firstPendingJob.sequenceNumber,
        currentJobDisplayId: job.jobId || `#${job.sequenceNumber}`
      });
    }
    
    // Also check if there are any in-progress jobs with lower sequence numbers
    if (job.sequenceNumber !== null) {
      // Find any pending job with a lower sequence number for the same scheduled date
      const earlierPendingJob = await Job.findOne({
        assignedTo: req.user._id,
        status: 'pending',
        scheduledDate: {
          $gte: startOfDay,
          $lt: endOfDay
        },
        sequenceNumber: { $lt: job.sequenceNumber, $ne: null }
      }).sort({ sequenceNumber: 1 });

      if (earlierPendingJob) {
        return res.status(400).json({ 
          message: `You cannot skip jobs in the sequence. Please start job ${earlierPendingJob.jobId || `#${earlierPendingJob.sequenceNumber}`} first before starting job ${job.jobId || `#${job.sequenceNumber}`}.`,
          nextJobId: earlierPendingJob._id,
          nextJobDisplayId: earlierPendingJob.jobId || `#${earlierPendingJob.sequenceNumber}`,
          nextSequenceNumber: earlierPendingJob.sequenceNumber,
          currentJobDisplayId: job.jobId || `#${job.sequenceNumber}`
        });
      }
    }

    const { startLocation } = req.body;

    // Update job with start location and status
    const updatedJob = await Job.findByIdAndUpdate(
      req.params.id,
      {
        status: 'in_progress',
        startLocation: {
          latitude: startLocation.latitude,
          longitude: startLocation.longitude,
          timestamp: new Date(startLocation.timestamp)
        }
      },
      { new: true }
    ).populate('assignedTo', 'firstName lastName username employeeId department');

    res.json({
      success: true,
      message: 'Job started successfully',
      job: updatedJob
    });
  } catch (error) {
    console.error('Start job error:', error);
    res.status(500).json({ message: 'Server Error', error: error.message });
  }
});

// @route   POST /api/trueread/jobs/:id/complete
// @desc    Complete a job with location tracking and meter readings
// @access  Private (Meter readers only)
router.post('/:id/complete', protect, async (req, res) => {
  try {
    if (req.user.role !== 'meter_reader') {
      return res.status(403).json({ message: 'Access denied. Meter readers only.' });
    }

    const job = await Job.findById(req.params.id);

    if (!job) {
      return res.status(404).json({ message: 'Job not found' });
    }

    // Check if job is assigned to current user
    if (job.assignedTo.toString() !== req.user.id) {
      return res.status(403).json({ message: 'Access denied. Job not assigned to you.' });
    }

    // Check if job is in progress
    if (job.status !== 'in_progress') {
      return res.status(400).json({ message: 'Job is not in progress' });
    }

    // Log incoming request
    console.log('📥 POST Job completion request received:', {
      jobId: req.params.id,
      hasPhotoUrls: !!req.body.photoUrls,
      photoUrls: req.body.photoUrls,
      hasPhotos: !!req.body.photos,
      photos: req.body.photos
    });

    const { endLocation, distanceTraveled, locationHistory, meterReadings, photoUrls, photos } = req.body;
    let normalizedPinnedLocation = null;
    if (req.body.pinnedLocation != null) {
      try {
        normalizedPinnedLocation = normalizePinnedLocation(req.body.pinnedLocation);
      } catch (error) {
        return res.status(400).json({ message: error.message });
      }
    }

    // Process photoUrls or photos - filter and validate
    const incomingPhotos = uniquePhotoUrls(photoUrls, photos).slice(0, 2);
    let processedPhotos = [];
    let processedMeterPhotos = [];
    
    if (incomingPhotos && Array.isArray(incomingPhotos) && incomingPhotos.length > 0) {
      processedPhotos = incomingPhotos.filter(p => {
        if (!p || typeof p !== 'string') return false;
        const trimmed = p.trim();
        return trimmed !== '' && (trimmed.startsWith('https://') || trimmed.startsWith('http://') || trimmed.startsWith('/uploads/'));
      });
      
      console.log('📸 Processing photos:', {
        received: incomingPhotos.length,
        valid: processedPhotos.length,
        urls: processedPhotos
      });
      
      // Create meterPhotos entries
      processedMeterPhotos = processedPhotos.map((photoUrl) => ({
        meterType: job.jobType || 'meter',
        photoUrl: photoUrl,
        timestamp: new Date()
      }));
    }

    // Prepare update data
    const updateData = {
      status: 'completed',
      completedDate: new Date(),
      endLocation: {
        latitude: endLocation.latitude,
        longitude: endLocation.longitude,
        timestamp: new Date(endLocation.timestamp)
      },
      distanceTraveled: distanceTraveled || 0,
      locationHistory: locationHistory || [],
      meterReadings: meterReadings || {}
    };
    if (normalizedPinnedLocation) {
      updateData.pinnedLocation = normalizedPinnedLocation;
    }

    // Always save photos if we have processed photos
    if (processedPhotos.length > 0) {
      updateData.photos = processedPhotos;
      console.log('✅ Saving photos to database:', processedPhotos);
    }
    if (processedMeterPhotos.length > 0) {
      updateData.meterPhotos = processedMeterPhotos;
      console.log('✅ Saving meterPhotos to database:', processedMeterPhotos.length, 'photos');
    }

    console.log('📝 Updating job with data:', {
      hasPhotos: !!updateData.photos,
      photosCount: updateData.photos?.length || 0,
      hasMeterPhotos: !!updateData.meterPhotos,
      meterPhotosCount: updateData.meterPhotos?.length || 0
    });

    // Update job with completion data
    const updatedJob = await Job.findByIdAndUpdate(
      req.params.id,
      updateData,
      { new: true }
    )
      .populate('assignedTo', 'firstName lastName username employeeId department')
      .populate('house', 'address postcode city county latitude longitude meterType meterLocation');

    let locationWarning;
    if (normalizedPinnedLocation) {
      try {
        locationWarning = await savePinnedLocationForFutureJobs(job, normalizedPinnedLocation);
      } catch (error) {
        console.error('Job completed, but the pinned meter location could not be saved for future visits:', error);
        locationWarning = 'The job was completed, but the pinned location could not be saved for future visits.';
      }
    }

    res.json({
      success: true,
      message: 'Job completed successfully',
      job: updatedJob,
      ...(locationWarning && { locationWarning })
    });
  } catch (error) {
    console.error('Complete job error:', error);
    res.status(500).json({ message: 'Server Error', error: error.message });
  }
});

// @route   POST /api/trueread/jobs/:id/location
// @desc    Update job location during tracking
// @access  Private (Meter readers only)
router.post('/:id/location', protect, async (req, res) => {
  try {
    if (req.user.role !== 'meter_reader') {
      return res.status(403).json({ message: 'Access denied. Meter readers only.' });
    }

    const job = await Job.findById(req.params.id);

    if (!job) {
      return res.status(404).json({ message: 'Job not found' });
    }

    // Check if job is assigned to current user
    if (job.assignedTo.toString() !== req.user.id) {
      return res.status(403).json({ message: 'Access denied. Job not assigned to you.' });
    }

    const { latitude, longitude, timestamp } = req.body;

    // Add location to history
    const locationUpdate = {
      latitude,
      longitude,
      timestamp: new Date(timestamp)
    };

    await Job.findByIdAndUpdate(
      req.params.id,
      {
        $push: { locationHistory: locationUpdate }
      }
    );

    res.json({
      success: true,
      message: 'Location updated successfully'
    });
  } catch (error) {
    console.error('Update location error:', error);
    res.status(500).json({ message: 'Server Error', error: error.message });
  }
});

// @route   GET /api/trueread/jobs/:id/location
// @desc    Get job location data
// @access  Private
router.get('/:id/location', protect, async (req, res) => {
  try {
    const job = await Job.findById(req.params.id);

    if (!job) {
      return res.status(404).json({ message: 'Job not found' });
    }

    // If user is meter_reader, only show their jobs
    if (req.user.role === 'meter_reader' && job.assignedTo.toString() !== req.user.id) {
      return res.status(403).json({ message: 'Access denied' });
    }

    res.json({
      success: true,
      data: {
        jobId: job._id,
        startLocation: job.startLocation,
        endLocation: job.endLocation,
        distanceTraveled: job.distanceTraveled,
        locationHistory: job.locationHistory,
        status: job.status
      }
    });
  } catch (error) {
    console.error('Get job location error:', error);
    res.status(500).json({ message: 'Server Error', error: error.message });
  }
});

// @route   DELETE /api/trueread/jobs/bulk
// @desc    Delete multiple jobs by IDs
// @access  Private (Admin only)
// NOTE: This route must be defined BEFORE /:id route to avoid route matching conflicts
router.delete('/bulk', protect, async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Access denied. Admin only.' });
    }

    // Log request body for debugging
    console.log('Bulk delete request body:', req.body);
    console.log('Request method:', req.method);
    console.log('Request headers content-type:', req.headers['content-type']);

    // Try to get jobIds from body, query, or params
    let jobIds = req.body?.jobIds;
    
    // Fallback: check query string if body is empty (some clients don't send body in DELETE)
    if (!jobIds && req.query.jobIds) {
      try {
        jobIds = JSON.parse(req.query.jobIds);
      } catch (e) {
        jobIds = Array.isArray(req.query.jobIds) ? req.query.jobIds : [req.query.jobIds];
      }
    }

    // Check if body is empty or undefined
    if (!req.body && !req.query.jobIds) {
      console.error('Bulk delete: No request body or query params found');
      return res.status(400).json({ 
        message: 'Request body with jobIds array is required',
        hint: 'Send jobIds in request body: { "jobIds": ["id1", "id2", ...] }'
      });
    }

    if (!jobIds || !Array.isArray(jobIds) || jobIds.length === 0) {
      console.error('Bulk delete: Invalid jobIds', { jobIds, body: req.body, query: req.query });
      return res.status(400).json({ 
        message: 'Job IDs array is required and must be a non-empty array',
        received: { body: req.body, query: req.query }
      });
    }

    // Validate all IDs are valid ObjectIds
    const validIds = jobIds.filter(id => {
      if (!id || typeof id !== 'string') return false;
      return mongoose.Types.ObjectId.isValid(id);
    });
    
    if (validIds.length === 0) {
      return res.status(400).json({ 
        message: 'No valid job IDs provided',
        receivedIds: jobIds 
      });
    }

    // Convert string IDs to ObjectIds
    const objectIds = validIds.map(id => new mongoose.Types.ObjectId(id));

    // Delete jobs
    const result = await Job.deleteMany({ _id: { $in: objectIds } });

    console.log(`Bulk delete: Deleted ${result.deletedCount} job(s) out of ${validIds.length} requested`);

    // Emit WebSocket event for bulk job deletion
    if (global.io) {
      global.io.to('admin_room').emit('jobUpdate', {
        type: 'jobsBulkDeleted',
        count: result.deletedCount,
        jobIds: validIds,
        timestamp: new Date()
      });
    }

    res.json({ 
      success: true,
      message: `Successfully deleted ${result.deletedCount} job(s)`,
      deletedCount: result.deletedCount,
      requestedCount: validIds.length
    });
  } catch (error) {
    console.error('Bulk delete jobs error:', error);
    console.error('Error stack:', error.stack);
    res.status(500).json({ 
      message: 'Server Error', 
      error: error.message,
      stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
    });
  }
});

// @route   DELETE /api/trueread/jobs/:id
// @desc    Delete a job
// @access  Private (Admin only)
// NOTE: This route must be defined AFTER /bulk route to avoid route matching conflicts
router.delete('/:id', protect, async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Access denied. Admin only.' });
    }

    // Validate that the ID is a valid ObjectId
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ 
        message: 'Invalid job ID format',
        hint: 'If you meant to delete multiple jobs, use the /bulk endpoint'
      });
    }

    const job = await Job.findByIdAndDelete(req.params.id);

    if (!job) {
      return res.status(404).json({ message: 'Job not found' });
    }

    // Emit WebSocket event for job deletion
    if (global.io) {
      global.io.to('admin_room').emit('jobUpdate', {
        type: 'jobDeleted',
        jobId: req.params.id,
        timestamp: new Date()
      });
    }

    res.json({ message: 'Job deleted successfully' });
  } catch (error) {
    console.error('Delete job error:', error);
    res.status(500).json({ message: 'Server Error', error: error.message });
  }
});

// @route   DELETE /api/trueread/jobs/user/:userId
// @desc    Delete all jobs assigned to a specific user
// @access  Private (Admin only)
router.delete('/user/:userId', protect, async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Access denied. Admin only.' });
    }

    const { userId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ message: 'Invalid user ID' });
    }

    // Verify user exists
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Delete all jobs assigned to this user
    const result = await Job.deleteMany({ assignedTo: userId });

    // Emit WebSocket event for bulk job deletion
    if (global.io) {
      global.io.to('admin_room').emit('jobUpdate', {
        type: 'userJobsDeleted',
        userId: userId,
        count: result.deletedCount,
        timestamp: new Date()
      });

      // Also notify the user
      global.io.to(`user_${userId}`).emit('jobUpdate', {
        type: 'allJobsDeleted',
        message: 'All your jobs have been deleted by admin',
        timestamp: new Date()
      });
    }

    res.json({ 
      success: true,
      message: `Successfully deleted ${result.deletedCount} job(s) for user ${user.firstName} ${user.lastName}`,
      deletedCount: result.deletedCount,
      user: {
        _id: user._id,
        firstName: user.firstName,
        lastName: user.lastName,
        username: user.username
      }
    });
  } catch (error) {
    console.error('Delete user jobs error:', error);
    res.status(500).json({ message: 'Server Error', error: error.message });
  }
});

module.exports = router;
