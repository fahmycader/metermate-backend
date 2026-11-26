const { createCompletedReadingsCsv } = require('../../../utils/completedReadingsCsv');

describe('createCompletedReadingsCsv', () => {
  it('exports job and associated meter-reading details in separate rows', () => {
    const job = {
      _id: 'job-1',
      jobId: '000123',
      jobType: 'electricity',
      status: 'completed',
      address: { street: '1 Main St', city: 'London', postcode: 'AB1 2CD' },
      assignedTo: { firstName: 'Alex', lastName: 'Reader', employeeId: 'E12' },
      meterReadings: { electric: 12345 },
      pinnedLocation: { latitude: 51.5, longitude: -0.12, source: 'gps' },
    };
    const readingsByJob = new Map([
      ['job-1', [
        { _id: 'reading-1', sup: 'SUP-1', reg1: '12345' },
        { _id: 'reading-2', sup: 'SUP-2', reg1: '67890' },
      ]],
    ]);

    const csv = createCompletedReadingsCsv([job], readingsByJob);

    expect(csv).toContain('"Job ID","Database Job ID"');
    expect(csv).toContain('"000123","job-1","electricity","completed"');
    expect(csv).toContain('"Alex Reader"');
    expect(csv).toContain('"51.5","-0.12","","gps"');
    expect(csv).toContain('"reading-1"');
    expect(csv).toContain('"SUP-1"');
    expect(csv).toContain('"reading-2"');
    expect(csv).toContain('"SUP-2"');
    expect(csv.split('\r\n')).toHaveLength(3);
  });

  it('keeps formula-like user text from being evaluated by spreadsheet software', () => {
    const csv = createCompletedReadingsCsv([{
      _id: 'job-2',
      cust: '=HYPERLINK("https://example.invalid")',
    }]);

    expect(csv).toContain(`"'=HYPERLINK(""https://example.invalid"")"`);
  });

  it('exports coordinates stored on the linked house when a job has no pin coordinates', () => {
    const csv = createCompletedReadingsCsv([{
      _id: 'job-3',
      pinnedLocation: { source: 'gps' },
      house: {
        meterLocation: { latitude: 51.5, longitude: -0.12, source: 'manual' },
      },
    }]);

    expect(csv).toContain('"51.5","-0.12","","manual"');
  });
});
