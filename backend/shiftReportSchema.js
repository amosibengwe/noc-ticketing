/* ============================================================
   Technician Daily Shift Report - canonical field schema.
   Used by the REST API, the dynamic frontend form (via /schema)
   and the server-side PDF renderer. Keep keys stable.
   ============================================================ */

'use strict';

// tone: '' neutral | 'ok' green | 'warn' amber | 'bad' red
const O = (v, t = '') => ({ v, t });

const STATUS_OPTS = [O('Normal', 'ok'), O('Running', 'ok'), O('Standby', 'ok'), O('Auto/Ready', 'ok'), O('On Battery', 'warn'), O('Bypass', 'warn'), O('Intermittent', 'warn'), O('Off', 'warn'), O('Fault', 'bad'), O('Alarm', 'bad'), O('Outage', 'bad'), O('Critical', 'bad')];

const SHIFT_REPORT_SCHEMA = {
  shifts: ['Day', 'Night'],
  shiftWindows: { Day: '06:00-18:00', Night: '18:00-06:00' },
  sections: [
    {
      id: 'generators', title: 'Generators A & B', kind: 'units',
      units: ['Generator A', 'Generator B'],
      columns: [
        { k: 'status', label: 'Status', type: 'select', options: [O('Running', 'ok'), O('Standby', 'ok'), O('Auto/Ready', 'ok'), O('Fault', 'bad'), O('Off', 'warn')] },
        { k: 'mode', label: 'Operating mode', type: 'select', options: [O('Auto', 'ok'), O('Manual', 'warn'), O('Off', 'warn')] },
        { k: 'fuel', label: 'Fuel level (%)', type: 'number', unit: '%' },
        { k: 'hours', label: 'Running hours', type: 'number', unit: 'h' },
        { k: 'starts', label: 'Starts', type: 'number' },
        { k: 'crankV', label: 'Crank voltage', type: 'number', unit: 'V' },
        { k: 'oil', label: 'Engine oil level', type: 'select', options: [O('Normal', 'ok'), O('Low', 'warn'), O('Critical', 'bad')] },
      ],
    },
    {
      id: 'utility', title: 'Utility availability', kind: 'fields',
      fields: [
        { k: 'status', label: 'Utility availability', type: 'select', options: [O('Available', 'ok'), O('Intermittent', 'warn'), O('Outage', 'bad')] },
        { k: 'voltage', label: 'Utility voltage', type: 'number', unit: 'V' },
        { k: 'remarks', label: 'Remarks', type: 'text', span: 2 },
      ],
    },
    {
      id: 'tco', title: 'TCO A & B', kind: 'units',
      units: ['TCO A', 'TCO B'],
      columns: [
        { k: 'condition', label: 'Condition', type: 'select', options: [O('Good', 'ok'), O('Fair', 'warn'), O('Poor', 'bad'), O('Fault', 'bad')] },
        { k: 'powerFactor', label: 'Leading / Lagging', type: 'select', options: [O('Leading', 'ok'), O('Lagging', 'warn'), O('N/A', '')] },
        { k: 'tablet', label: 'Tablet status', type: 'select', options: [O('OK', 'ok'), O('Fault', 'bad'), O('N/A', '')] },
        { k: 'charging', label: 'Charging', type: 'select', options: [O('Charging', 'ok'), O('Not charging', 'warn'), O('N/A', '')] },
      ],
    },
    {
      id: 'ups', title: 'UPS A1-A3, B1-B3 & Mechanical UPS A/B', kind: 'units',
      units: ['UPS A1', 'UPS A2', 'UPS A3', 'UPS B1', 'UPS B2', 'UPS B3', 'Mechanical UPS A', 'Mechanical UPS B'],
      columns: [
        { k: 'status', label: 'Status / mode', type: 'select', options: STATUS_OPTS },
        { k: 'alarms', label: 'Alarms', type: 'text', placeholder: 'None / describe alarm' },
      ],
    },
    {
      id: 'firePanels', title: 'Fire detection panels', kind: 'units',
      units: ['Energy Centre', 'Data Hall', 'Battery Room'],
      columns: [
        { k: 'status', label: 'Panel status', type: 'select', options: [O('Normal', 'ok'), O('Alarm', 'bad'), O('Fault', 'bad'), O('Isolated', 'warn')] },
        { k: 'details', label: 'Details', type: 'text', placeholder: 'Panel indications / actions' },
      ],
    },
    {
      id: 'hvac', title: 'HVAC units 1-5', kind: 'units',
      units: ['HVAC 1', 'HVAC 2', 'HVAC 3', 'HVAC 4', 'HVAC 5'],
      columns: [
        { k: 'circuit', label: 'Circuit', type: 'text', placeholder: 'e.g. A / B' },
        { k: 'status', label: 'Operating status', type: 'select', options: [O('Running', 'ok'), O('Standby', 'ok'), O('Fault', 'bad'), O('Off', 'warn')] },
        { k: 'alarms', label: 'Alarms', type: 'text', placeholder: 'None / describe alarm' },
      ],
    },
    {
      id: 'cracInrow', title: 'In-row CRAC 1.1.6 - 1.1.8', kind: 'units',
      units: ['CRAC 1.1.6', 'CRAC 1.1.7', 'CRAC 1.1.8'],
      columns: [
        { k: 'status', label: 'Status', type: 'select', options: [O('Running', 'ok'), O('Standby', 'ok'), O('Fault', 'bad'), O('Off', 'warn')] },
        { k: 'alarms', label: 'Alarms / airflow', type: 'text', placeholder: 'None / describe' },
      ],
    },
    {
      id: 'cracBattery', title: 'Battery room CRAC 1.1.9 - 1.1.12', kind: 'units',
      units: ['CRAC 1.1.9', 'CRAC 1.1.10', 'CRAC 1.1.11', 'CRAC 1.1.12'],
      columns: [
        { k: 'status', label: 'Status', type: 'select', options: [O('Running', 'ok'), O('Standby', 'ok'), O('Fault', 'bad'), O('Off', 'warn')] },
        { k: 'alarms', label: 'Alarms / airflow', type: 'text', placeholder: 'None / describe' },
      ],
    },
    {
      id: 'general', title: 'General information', kind: 'fields',
      fields: [
        { k: 'gridConsumption', label: 'Grid consumption', type: 'number', unit: 'kWh' },
        { k: 'fuelConsumption', label: 'Fuel consumption', type: 'number', unit: 'L' },
        { k: 'avgSiteLoad', label: 'Average site load', type: 'number', unit: 'kW' },
        { k: 'itLoad', label: 'IT load', type: 'number', unit: 'kW' },
        { k: 'pue', label: 'PUE', type: 'number', step: '0.01' },
        { k: 'genRunHours', label: 'Generator running hours', type: 'number', unit: 'h' },
      ],
    },
    {
      id: 'fuelTanks', title: 'Fuel monitoring (levels in cm and litres)', kind: 'units',
      units: ['Day Tank A', 'Day Tank B', 'Bulk Tank A', 'Bulk Tank B'],
      columns: [
        { k: 'levelCm', label: 'Level (cm)', type: 'number', unit: 'cm' },
        { k: 'levelL', label: 'Level (litres)', type: 'number', unit: 'L' },
      ],
    },
    {
      id: 'cph', title: 'Generator CPH', kind: 'fields',
      fields: [
        { k: 'generatorCph', label: 'Generator CPH', type: 'text', placeholder: 'CPH reading / value' },
      ],
    },
    {
      id: 'notes', title: 'Observations & handover', kind: 'fields',
      fields: [
        { k: 'observations', label: 'Additional observations', type: 'textarea' },
        { k: 'activeFaults', label: 'Active faults', type: 'textarea', tone: 'bad' },
        { k: 'maintenance', label: 'Maintenance activities', type: 'textarea' },
        { k: 'pendingIssues', label: 'Pending issues', type: 'textarea', tone: 'warn' },
        { k: 'handover', label: 'Shift handover notes', type: 'textarea' },
      ],
    },
  ],
};

function fieldKey(sectionId, fieldKey) {
  return `${sectionId}::${fieldKey}`;
}
function unitKey(sectionId, unitIndex, columnKey) {
  return `${sectionId}::${unitIndex}::${columnKey}`;
}

function findOption(col, value) {
  return (col.options || []).find((o) => o.v === value) || null;
}

// Count severity selections. Returns { faultCount, alarmCount }.
function scanSeverity(data) {
  let faultCount = 0;
  let alarmCount = 0;
  for (const section of SHIFT_REPORT_SCHEMA.sections) {
    if (section.kind === 'fields') {
      for (const f of section.fields) {
        if (f.type !== 'select') continue;
        const opt = findOption(f, data[fieldKey(section.id, f.k)]);
        if (opt?.t === 'bad') {
          faultCount += 1;
          if (section.id === 'firePanels' && opt.v === 'Alarm') alarmCount += 1;
        }
      }
    } else if (section.kind === 'units') {
      section.units.forEach((_u, ui) => {
        for (const col of section.columns) {
          if (col.type !== 'select') continue;
          const opt = findOption(col, data[unitKey(section.id, ui, col.k)]);
          if (opt?.t === 'bad') {
            faultCount += 1;
            if (section.id === 'firePanels' && opt.v === 'Alarm') alarmCount += 1;
          }
        }
      });
    }
  }
  return { faultCount, alarmCount };
}

function defaultShift(nowDate = new Date()) {
  const h = nowDate.getHours();
  return h >= 6 && h < 18 ? 'Day' : 'Night';
}

module.exports = {
  SHIFT_REPORT_SCHEMA,
  fieldKey,
  unitKey,
  findOption,
  scanSeverity,
  defaultShift,
};
