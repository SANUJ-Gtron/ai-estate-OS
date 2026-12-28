import React, { useEffect, useState, useCallback, memo } from 'react';
import { Search, Plus, Download, Upload, Radar } from 'lucide-react';
import { apiFetch } from '../api.js';
import { COUNTRY_LIST, exportLeadsCsv, relativeTime } from '../lib/format.js';
import { Card, Badge, Button, Field, Toggle, Modal, EmptyState } from '../components/ui.jsx';

const LeadRow = memo(function LeadRow({ lead }) {
  return (
    <tr>
      <td>
        <strong>{lead.company}</strong>
        <div className="card-subtitle">{lead.website || lead.name || '—'}</div>
      </td>
      <td>{lead.city ? `${lead.city}, ` : ''}{lead.country}</td>
      <td>
        <div>{lead.email || '—'}</div>
        <div className="card-subtitle">{lead.phone || ''}</div>
      </td>
      <td><Badge tone={lead.score >= 70 ? 'accent' : 'neutral'}>{lead.score}</Badge></td>
      <td><Badge>{lead.stage}</Badge></td>
      <td>
        <div className="row" style={{ gap: 4 }}>
          {(lead.techGaps || []).slice(0, 2).map((g) => <Badge key={g} tone="warn">{g.replace(/_/g, ' ')}</Badge>)}
        </div>
      </td>
      <td className="card-subtitle">{relativeTime(lead.createdAt)}</td>
    </tr>
  );
});

export default function LeadHunter({ notify }) {
  const [country, setCountry] = useState('IN');
  const [city, setCity] = useState('Mumbai');
  const [limit, setLimit] = useState(15);
  const [minScore, setMinScore] = useState(40);
  const [requireEmail, setRequireEmail] = useState(false);
  const [techFilter, setTechFilter] = useState('any');
  const [source, setSource] = useState('auto');
  const [enrich, setEnrich] = useState(true);
  const [running, setRunning] = useState(false);
  const [lastRun, setLastRun] = useState(null);

  const [leads, setLeads] = useState([]);
  const [total, setTotal] = useState(0);
  const [q, setQ] = useState('');
  const [filterCountry, setFilterCountry] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [csvText, setCsvText] = useState('company,name,email,phone,website,country,city\n');
  const [importing, setImporting] = useState(false);
  const [form, setForm] = useState({ company: '', name: '', email: '', phone: '', website: '', country: 'IN', city: '' });

  const loadLeads = useCallback(async () => {
    try {
      const qs = new URLSearchParams({ limit: '100' });
      if (q.trim()) qs.set('q', q.trim());
      if (filterCountry) qs.set('country', filterCountry);
      const res = await apiFetch(`/api/leads?${qs.toString()}`);
      setLeads(res.leads || []);
      setTotal(res.total || 0);
    } catch (err) {
      notify(err.message, 'error');
    }
  }, [q, filterCountry, notify]);

  useEffect(() => { loadLeads(); }, [loadLeads]);

  async function runHunter(e) {
    e.preventDefault();
    setRunning(true);
    try {
      const res = await apiFetch('/api/agents/lead_hunter/run', {
        method: 'POST',
        body: { params: { country, city, limit: Number(limit), minScore: Number(minScore), requireEmail, techFilter, enrich, source } }
      });
      setLastRun(res.run);
      notify(res.run.summary || 'Discovery complete', res.run.status === 'error' ? 'error' : 'ok');
      loadLeads();
    } catch (err) {
      notify(err.message, 'error');
    } finally {
      setRunning(false);
    }
  }

  async function createLead(e) {
    e.preventDefault();
    try {
      await apiFetch('/api/leads', { method: 'POST', body: form });
      notify('Lead added.');
      setAddOpen(false);
      setForm({ company: '', name: '', email: '', phone: '', website: '', country: 'IN', city: '' });
      loadLeads();
    } catch (err) {
      notify(err.message, 'error');
    }
  }

  async function importCsv(e) {
    e.preventDefault();
    setImporting(true);
    try {
      const res = await apiFetch('/api/leads/import', {
        method: 'POST',
        body: { csv: csvText, country, city }
      });
      notify(`Imported ${res.inserted} leads (${res.duplicates} duplicates skipped).`);
      setImportOpen(false);
      setCsvText('company,name,email,phone,website,country,city\n');
      loadLeads();
    } catch (err) {
      notify(err.message, 'error');
    } finally {
      setImporting(false);
    }
  }

  return (
    <div className="stack-3">
      <div className="row-between">
        <div>
          <h2>Lead Hunter Agent</h2>
          <p className="card-subtitle">Google Places API + OpenStreetMap Overpass discovery, CSV import, SSRF-safe website audit & MX check.</p>
        </div>
        <div className="row">
          <Button size="sm" onClick={() => setImportOpen(true)}>
            <Upload size={14} strokeWidth={1.75} /> Import CSV
          </Button>
          <Button size="sm" onClick={() => exportLeadsCsv(leads)} disabled={leads.length === 0}>
            <Download size={14} strokeWidth={1.75} /> Export CSV
          </Button>
          <Button size="sm" variant="primary" onClick={() => setAddOpen(true)}>
            <Plus size={14} strokeWidth={1.75} /> Add Lead
          </Button>
        </div>
      </div>

      <Card title="Run Global Discovery" subtitle="Discovers real estate agencies, deduplicates, checks automation gaps, and scores 0–100">
        <form className="stack-2" onSubmit={runHunter}>
          <div className="grid-4">
            <Field label="Target Country">
              <select
                className="select"
                value={country}
                onChange={(e) => {
                  const c = e.target.value;
                  setCountry(c);
                  const found = COUNTRY_LIST.find((x) => x.code === c);
                  if (found) setCity(found.defaultCity);
                }}
              >
                {COUNTRY_LIST.map((c) => <option key={c.code} value={c.code}>{c.name} ({c.code})</option>)}
              </select>
            </Field>
            <Field label="City">
              <input className="input" value={city} onChange={(e) => setCity(e.target.value)} required />
            </Field>
            <Field label="Discovery Source">
              <select className="select" value={source} onChange={(e) => setSource(e.target.value)}>
                <option value="auto">Auto (Google Places → OSM)</option>
                <option value="osm">OpenStreetMap Overpass</option>
                <option value="google_places">Google Places API</option>
              </select>
            </Field>
            <Field label="Max Agencies (1–50)">
              <input className="input" type="number" min={1} max={50} value={limit} onChange={(e) => setLimit(e.target.value)} />
            </Field>
          </div>
          <div className="row-between">
            <div className="row" style={{ gap: 20, flexWrap: 'wrap' }}>
              <Field label="Tech Gap Filter">
                <select className="select" value={techFilter} onChange={(e) => setTechFilter(e.target.value)}>
                  <option value="any">All agencies</option>
                  <option value="no_crm">Missing CRM only</option>
                  <option value="no_chat">Missing live chat only</option>
                </select>
              </Field>
              <label className="row" style={{ gap: 8, fontSize: 'var(--t-xs)' }}>
                <span>Min Score: <strong className="num">{minScore}</strong></span>
                <input type="range" min={0} max={90} value={minScore} onChange={(e) => setMinScore(Number(e.target.value))} />
              </label>
              <label className="row" style={{ gap: 8, fontSize: 'var(--t-xs)' }}>
                <Toggle checked={requireEmail} onChange={setRequireEmail} label="Require Email" />
                <span>Require Email</span>
              </label>
              <label className="row" style={{ gap: 8, fontSize: 'var(--t-xs)' }}>
                <Toggle checked={enrich} onChange={setEnrich} label="Website Tech Audit" />
                <span>Audit Website & MX</span>
              </label>
            </div>
            <Button type="submit" variant="primary" disabled={running}>
              <Radar size={15} strokeWidth={1.75} /> {running ? 'Discovering...' : 'Run Lead Hunter'}
            </Button>
          </div>
          {lastRun && (
            <div className="wf-detail">
              <strong>Last run ({lastRun.status}):</strong> {lastRun.summary}
            </div>
          )}
        </form>
      </Card>

      <Card
        title={`Discovered Prospects (${total})`}
        action={
          <div className="row">
            <div style={{ position: 'relative' }}>
              <Search size={14} style={{ position: 'absolute', left: 10, top: 10, color: 'var(--text-subtle)' }} />
              <input
                className="input"
                placeholder="Search company, email, city..."
                value={q}
                onChange={(e) => setQ(e.target.value)}
                style={{ paddingLeft: 32, width: 220 }}
              />
            </div>
            <select className="select" value={filterCountry} onChange={(e) => setFilterCountry(e.target.value)} style={{ width: 140 }}>
              <option value="">All countries</option>
              {COUNTRY_LIST.map((c) => <option key={c.code} value={c.code}>{c.code} — {c.name}</option>)}
            </select>
          </div>
        }
      >
        {leads.length === 0 ? (
          <EmptyState icon={Radar} title="No prospects matched" description="Run Lead Hunter above, import a CSV list, or add a prospect manually." />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Agency</th>
                  <th>Market</th>
                  <th>Contact</th>
                  <th>Score</th>
                  <th>Stage</th>
                  <th>Automation Gaps</th>
                  <th>Added</th>
                </tr>
              </thead>
              <tbody>
                {leads.map((l) => <LeadRow key={l.id} lead={l} />)}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Modal open={importOpen} onClose={() => setImportOpen(false)} title="Import Real Estate Leads (CSV)">
        <form className="stack-2" onSubmit={importCsv}>
          <p className="card-subtitle">Paste CSV rows (max 500 per batch) with header columns: <code>company,name,email,phone,website,country,city</code></p>
          <textarea
            className="textarea mono"
            rows={8}
            required
            value={csvText}
            onChange={(e) => setCsvText(e.target.value)}
            placeholder={'company,name,email,phone,website,country,city\nSkyline Estates,Aarav,aarav@skyline.in,+919876543210,https://skyline.in,IN,Mumbai'}
          />
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" onClick={() => setImportOpen(false)}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={importing}>{importing ? 'Importing...' : 'Import Leads'}</Button>
          </div>
        </form>
      </Modal>

      <Modal open={addOpen} onClose={() => setAddOpen(false)} title="Add Prospect Manually">
        <form className="stack-2" onSubmit={createLead}>
          <Field label="Agency / Brokerage Name">
            <input className="input" required value={form.company} onChange={(e) => setForm({ ...form, company: e.target.value })} />
          </Field>
          <div className="grid-2">
            <Field label="Contact Name">
              <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </Field>
            <Field label="Work Email">
              <input className="input" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
            </Field>
          </div>
          <div className="grid-2">
            <Field label="Country">
              <select className="select" value={form.country} onChange={(e) => setForm({ ...form, country: e.target.value })}>
                {COUNTRY_LIST.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}
              </select>
            </Field>
            <Field label="City">
              <input className="input" value={form.city} onChange={(e) => setForm({ ...form, city: e.target.value })} />
            </Field>
          </div>
          <div className="grid-2">
            <Field label="Phone">
              <input className="input" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
            </Field>
            <Field label="Website">
              <input className="input" placeholder="https://" value={form.website} onChange={(e) => setForm({ ...form, website: e.target.value })} />
            </Field>
          </div>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <Button type="button" onClick={() => setAddOpen(false)}>Cancel</Button>
            <Button type="submit" variant="primary">Create Lead</Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
