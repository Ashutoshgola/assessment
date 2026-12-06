'use client';

import { useEffect, useState } from 'react';

const API = 'http://localhost:3001';

type EventRow = {
  event_id: string;
  type: string;
  status: string;
  attempt_count: number;
  attempt_limit: number;
  last_error: string | null;
  updated_at: string;
};

type Attempt = {
  attempt_number: number;
  worker_id: string;
  started_at: string;
  finished_at: string | null;
  result: string | null;
  error: string | null;
};

export default function Home() {
  const [events, setEvents] = useState<EventRow[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [attempts, setAttempts] = useState<Attempt[]>([]);

  async function loadEvents() {
    try {
      const res = await fetch(`${API}/events`);
      setEvents(await res.json());
    } catch {
      // API not reachable yet, try again on the next tick
    }
  }

  async function loadAttempts(eventId: string) {
    const res = await fetch(`${API}/events/${eventId}`);
    const data = await res.json();
    setAttempts(data.attempts ?? []);
  }

  async function retry(eventId: string) {
    await fetch(`${API}/events/${eventId}/retry`, { method: 'POST' });
    loadEvents();
  }

  useEffect(() => {
    loadEvents();
    const timer = setInterval(() => {
      loadEvents();
      if (open) loadAttempts(open);
    }, 2000);
    return () => clearInterval(timer);
  }, [open]);

  function toggle(eventId: string) {
    if (open === eventId) {
      setOpen(null);
      return;
    }
    setOpen(eventId);
    loadAttempts(eventId);
  }

  return (
    <main style={{ padding: 24, fontFamily: 'sans-serif' }}>
      <h1>Webhook events</h1>
      <p>Refreshes every 2 seconds. Click a row to see its attempts.</p>

      <table border={1} cellPadding={6} style={{ borderCollapse: 'collapse', width: '100%' }}>
        <thead>
          <tr>
            <th>Event</th>
            <th>Type</th>
            <th>Status</th>
            <th>Attempts</th>
            <th>Last error</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {events.map((e) => (
            <>
              <tr key={e.event_id} onClick={() => toggle(e.event_id)} style={{ cursor: 'pointer' }}>
                <td>{e.event_id}</td>
                <td>{e.type}</td>
                <td>{e.status}</td>
                <td>
                  {e.attempt_count} / {e.attempt_limit}
                </td>
                <td>{e.last_error}</td>
                <td>
                  {e.status === 'failed' && (
                    <button
                      onClick={(ev) => {
                        ev.stopPropagation();
                        retry(e.event_id);
                      }}
                    >
                      Retry
                    </button>
                  )}
                </td>
              </tr>
              {open === e.event_id && (
                <tr key={`${e.event_id}-history`}>
                  <td colSpan={6}>
                    {attempts.length === 0 ? (
                      'No attempts yet'
                    ) : (
                      <ul>
                        {attempts.map((a) => (
                          <li key={a.attempt_number}>
                            #{a.attempt_number} by {a.worker_id}: {a.result ?? 'running'}
                            {a.error ? ` (${a.error})` : ''}
                          </li>
                        ))}
                      </ul>
                    )}
                  </td>
                </tr>
              )}
            </>
          ))}
        </tbody>
      </table>
    </main>
  );
}