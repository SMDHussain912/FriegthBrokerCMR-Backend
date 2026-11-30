const loadService = require('./loadService');
const Company = require('../models/Company');
const Carrier = require('../models/Carrier');
const { buildStructuredPdf } = require('../utils/pdfGenerator');

function fmtDate(val) {
  if (!val) return 'TBD';
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return 'TBD';
  return d.toISOString().slice(0, 10);
}

function fmtMoney(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return '$0.00';
  return `$${num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtAddress(loc = {}) {
  const parts = [loc.facilityName, loc.address, loc.city, loc.state, loc.zip].filter(Boolean);
  return parts.length > 0 ? parts.join(', ') : 'Not specified';
}

async function resolveCompanyAndCarrier(req, load) {
  const [company, carrier] = await Promise.all([
    req.companyId ? Company.findById(req.companyId).select('name mcNumber dotNumber').lean() : null,
    load.assignedCarrier
      ? Carrier.findById(load.assignedCarrier).select('legalName dbaName dotNumber mcNumber phone email').lean()
      : null,
  ]);
  return { company, carrier };
}

async function generateRateConfirmationPdf(req, loadId) {
  const result = await loadService.getLoad(req, loadId);
  const load = result.load || result;
  const { company, carrier } = await resolveCompanyAndCarrier(req, load);

  const companyName = company?.name || 'FreightBrokerCMR Brokerage';
  const carrierName = carrier?.legalName || carrier?.dbaName || load.carrierName || 'Unassigned Carrier';
  const carrierIds = carrier
    ? `DOT: ${carrier.dotNumber || 'N/A'} | MC: ${carrier.mcNumber || 'N/A'}`
    : 'Pending Carrier Assignment';

  const carrierRate = load.carrierRate ?? load.rate ?? load.linehaulRate ?? 0;

  const pdfBuffer = buildStructuredPdf({
    title: 'CARRIER RATE CONFIRMATION',
    subtitle: `${companyName} — Official Dispatch & Rate Agreement`,
    docNumber: `LOAD #${load.loadNumber || load._id}`,
    companyName,
    summaryPairs: [
      { label: 'Load Number', value: load.loadNumber || String(load._id) },
      { label: 'Status', value: load.status || 'OPEN' },
      { label: 'Equipment', value: load.equipmentType || 'DRY_VAN' },
      { label: 'Total Carrier Pay', value: fmtMoney(carrierRate) },
      { label: 'Pickup Date', value: fmtDate(load.origin?.pickupDate || load.pickupDate) },
      { label: 'Delivery Date', value: fmtDate(load.destination?.deliveryDate || load.deliveryDate) },
    ],
    sections: [
      {
        heading: 'CARRIER & BROKER DETAILS',
        lines: [
          `Brokerage: ${companyName}`,
          `Carrier: ${carrierName} (${carrierIds})`,
          carrier?.email || carrier?.phone ? `Carrier Contact: ${carrier.email || ''} ${carrier.phone || ''}`.trim() : 'Carrier Contact: On file',
        ],
      },
      {
        heading: 'PICKUP (SHIPPER)',
        lines: [
          `Location: ${fmtAddress(load.origin)}`,
          `Scheduled Pickup: ${fmtDate(load.origin?.pickupDate || load.pickupDate)}`,
          load.origin?.contactName ? `Contact: ${load.origin.contactName} ${load.origin.contactPhone || ''}`.trim() : 'Contact: Standard receiving hours',
        ],
      },
      {
        heading: 'DELIVERY (CONSIGNEE)',
        lines: [
          `Location: ${fmtAddress(load.destination)}`,
          `Scheduled Delivery: ${fmtDate(load.destination?.deliveryDate || load.deliveryDate)}`,
          load.destination?.contactName ? `Contact: ${load.destination.contactName} ${load.destination.contactPhone || ''}`.trim() : 'Contact: Standard receiving hours',
        ],
      },
      {
        heading: 'FREIGHT & RATE TERMS',
        lines: [
          `Commodity: ${load.commodity || 'General Freight'} | Weight: ${load.weightLbs || load.weight || 'TBD'} lbs`,
          `Declared Cargo Value: ${fmtMoney(load.declaredCargoValue || 100000)}`,
          `Agreed Linehaul / Rate: ${fmtMoney(carrierRate)} (All-in unless accessorials pre-approved in writing)`,
          'POD Requirement: Signed Bill of Lading (BOL) must be uploaded within 24 hours of delivery.',
        ],
      },
    ],
  });

  return {
    buffer: pdfBuffer,
    filename: `rate-confirmation-${load.loadNumber || load._id}.pdf`,
  };
}

async function generateBolPdf(req, loadId) {
  const result = await loadService.getLoad(req, loadId);
  const load = result.load || result;
  const { company, carrier } = await resolveCompanyAndCarrier(req, load);

  const companyName = company?.name || 'FreightBrokerCMR Brokerage';
  const carrierName = carrier?.legalName || carrier?.dbaName || load.carrierName || 'Assigned Carrier';

  const pdfBuffer = buildStructuredPdf({
    title: 'UNIFORM STRAIGHT BILL OF LADING (BOL)',
    subtitle: `${companyName} — Non-Negotiable Freight Receipt`,
    docNumber: `BOL #${load.loadNumber || load._id}`,
    companyName,
    summaryPairs: [
      { label: 'BOL / Load #', value: load.loadNumber || String(load._id) },
      { label: 'Ship Date', value: fmtDate(load.origin?.pickupDate || load.pickupDate) },
      { label: 'Carrier', value: carrierName },
      { label: 'Equipment', value: load.equipmentType || 'DRY_VAN' },
      { label: 'DOT / MC', value: carrier ? `${carrier.dotNumber || 'N/A'} / ${carrier.mcNumber || 'N/A'}` : 'On File' },
      { label: 'Freight Terms', value: 'Third-Party Prepaid (Brokerage)' },
    ],
    sections: [
      {
        heading: 'SHIPPER (FROM)',
        lines: [
          `Shipper: ${load.shipperName || load.origin?.facilityName || 'Shipper'}`,
          `Address: ${fmtAddress(load.origin)}`,
        ],
      },
      {
        heading: 'CONSIGNEE (TO)',
        lines: [
          `Consignee: ${load.destination?.facilityName || 'Consignee'}`,
          `Address: ${fmtAddress(load.destination)}`,
          `Expected Delivery: ${fmtDate(load.destination?.deliveryDate || load.deliveryDate)}`,
        ],
      },
      {
        heading: 'COMMODITY & HANDLING',
        lines: [
          `Description: ${load.commodity || 'General Freight'}`,
          `Weight: ${load.weightLbs || load.weight || 'TBD'} lbs  |  Hazmat: ${load.hazmat ? 'YES' : 'NO'}`,
          `Declared Value: ${fmtMoney(load.declaredCargoValue || 100000)}`,
          `Special Instructions: ${load.notes || 'Keep dry and intact. Driver count & seal verification required.'}`,
        ],
      },
      {
        heading: 'RECEIVED IN APPARENT GOOD ORDER',
        lines: [
          'Received subject to the classifications and tariffs in effect on the date of issue of this Bill of Lading.',
          'Any exceptions, shortages, or damages must be noted clearly at delivery prior to driver departure.',
        ],
      },
    ],
  });

  return {
    buffer: pdfBuffer,
    filename: `bol-${load.loadNumber || load._id}.pdf`,
  };
}

module.exports = {
  generateRateConfirmationPdf,
  generateBolPdf,
};
