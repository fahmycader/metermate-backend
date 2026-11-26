const headers = [
  'Job ID',
  'Database Job ID',
  'Job Type',
  'Job Status',
  'Priority',
  'Sequence Number',
  'Job SUP',
  'Job JT',
  'Customer Reference',
  'Customer Read',
  'Street',
  'City',
  'State',
  'Postcode',
  'Country',
  'Operative',
  'Operative Username',
  'Employee ID',
  'Scheduled Date',
  'Completed Date',
  'Meter Make',
  'Meter Model',
  'Meter Serial Number',
  'Electric Reading',
  'Gas Reading',
  'Water Reading',
  'Job Meter Readings (JSON)',
  'Job Register 1',
  'Register IDs',
  'Register Values',
  'Risk',
  'Meter Inspection',
  'Register Count',
  'Job Photos',
  'Meter Photos',
  'Pinned Latitude',
  'Pinned Longitude',
  'Pinned Accuracy',
  'Pinned Source',
  'Pinned At',
  'Job Location Latitude',
  'Job Location Longitude',
  'Start Location Latitude',
  'Start Location Longitude',
  'Start Location Time',
  'End Location Latitude',
  'End Location Longitude',
  'End Location Time',
  'Valid No Access',
  'No Access Reason',
  'Notes',
  'Points',
  'Award',
  'Distance Traveled (miles)',
  'Reading Record ID',
  'Reading Operative',
  'Reading Employee ID',
  'Reading User ID',
  'Reading SUP',
  'Reading JT',
  'Reading Customer Reference',
  'Reading Address 1',
  'Reading Address 2',
  'Reading Address 3',
  'Reading Customer Read',
  'Reading NoR',
  'Reading RC',
  'Reading Meter Make',
  'Reading Meter Model',
  'Reading Register ID',
  'Reading Register Value',
  'Reading Date',
  'Reading Latitude',
  'Reading Longitude',
  'Reading Photos',
  'Reading Notes',
];

function csvCell(value) {
  if (value == null) return '""';

  const rawValue = value instanceof Date
    ? value.toISOString()
    : typeof value === 'object'
      ? JSON.stringify(value)
      : String(value);
  const safeValue = typeof value === 'string' && /^[\s\u0000-\u001f]*[=+\-@]/.test(rawValue)
    ? `'${rawValue}`
    : rawValue;

  return `"${safeValue.replace(/"/g, '""')}"`;
}

function operatorName(operator) {
  if (!operator || typeof operator !== 'object') return '';
  return [operator.firstName, operator.lastName].filter(Boolean).join(' ');
}

function getPinnedLocation(job) {
  for (const location of [job.pinnedLocation, job.house?.meterLocation]) {
    if (location?.latitude == null || location?.longitude == null) continue;

    const latitude = Number(location.latitude);
    const longitude = Number(location.longitude);
    if (
      Number.isFinite(latitude) &&
      latitude >= -90 &&
      latitude <= 90 &&
      Number.isFinite(longitude) &&
      longitude >= -180 &&
      longitude <= 180
    ) {
      return location;
    }
  }
  return null;
}

function createCompletedReadingsCsv(jobs, readingsByJob = new Map()) {
  const rows = [headers];

  for (const job of jobs) {
    const readings = readingsByJob.get(String(job._id)) || [];
    const jobReadings = readings.length > 0 ? readings : [null];
    const pinnedLocation = getPinnedLocation(job);

    for (const reading of jobReadings) {
      const row = [
        job.jobId || job._id,
        job._id,
        job.jobType,
        job.status,
        job.priority,
        job.sequenceNumber,
        job.sup,
        job.jt,
        job.cust,
        job.customerRead,
        job.address?.street || job.house?.address,
        job.address?.city || job.house?.city,
        job.address?.state || job.house?.county,
        job.address?.postcode || job.house?.postcode,
        job.address?.country,
        operatorName(job.assignedTo),
        job.assignedTo?.username,
        job.assignedTo?.employeeId,
        job.scheduledDate,
        job.completedDate,
        job.meterMake,
        job.meterModel,
        job.meterSerialNumber,
        job.meterReadings?.electric,
        job.meterReadings?.gas,
        job.meterReadings?.water,
        job.meterReadings,
        job.meterReadings?.reg1,
        job.registerIds,
        job.registerValues,
        job.risk,
        job.mInspec,
        job.numRegisters,
        job.photos,
        job.meterPhotos,
        pinnedLocation?.latitude,
        pinnedLocation?.longitude,
        pinnedLocation?.accuracy,
        pinnedLocation?.source,
        pinnedLocation?.pinnedAt,
        job.location?.latitude,
        job.location?.longitude,
        job.startLocation?.latitude,
        job.startLocation?.longitude,
        job.startLocation?.timestamp,
        job.endLocation?.latitude,
        job.endLocation?.longitude,
        job.endLocation?.timestamp,
        job.validNoAccess,
        job.noAccessReason,
        job.notes,
        job.points,
        job.award,
        job.distanceTraveled,
        reading?._id,
        operatorName(reading?.meterReader),
        reading?.meterReader?.employeeId,
        reading?.meterReader?._id || reading?.meterReader,
        reading?.sup,
        reading?.jt,
        reading?.cust,
        reading?.address1,
        reading?.address2,
        reading?.address3,
        reading?.customerRead,
        reading?.noR,
        reading?.rc,
        reading?.makeOfMeter,
        reading?.model,
        reading?.regID1,
        reading?.reg1,
        reading?.readingDate,
        reading?.location?.latitude,
        reading?.location?.longitude,
        reading?.photos,
        reading?.notes,
      ];
      rows.push(row);
    }
  }

  return `\uFEFF${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}`;
}

module.exports = { createCompletedReadingsCsv };
