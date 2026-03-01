import React, { useState, useEffect, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import { APIProvider, Map, useMap } from '@vis.gl/react-google-maps';
import { GoogleMapsOverlay } from '@deck.gl/google-maps';
import { HeatmapLayer } from '@deck.gl/aggregation-layers';

interface Point {
  lat: number;
  lng: number;
}

interface Breakdown {
  by_city?: Record<string, number>;
  by_county?: Record<string, number>;
  by_state?: Record<string, number>;
  by_country?: Record<string, number>;
  total: number;
  with_location: number;
}

interface MapData {
  points: Point[];
  breakdown: Breakdown;
}

// ─── Heatmap Overlay Component ───
function DeckGLOverlay({ points }: { points: Point[] }) {
  const map = useMap();

  useEffect(() => {
    if (!map || points.length === 0) return;

    const overlay = new GoogleMapsOverlay({
      layers: [
        new HeatmapLayer({
          id: 'heatmap',
          data: points,
          getPosition: (d: Point) => [d.lng, d.lat],
          getWeight: () => 1,
          radiusPixels: 30,
          intensity: 1,
          threshold: 0.05,
          colorRange: [
            [255, 255, 178],
            [254, 204, 92],
            [253, 141, 60],
            [240, 59, 32],
            [189, 0, 38],
          ],
        }),
      ],
    });

    overlay.setMap(map);
    return () => overlay.setMap(null);
  }, [map, points]);

  return null;
}

// ─── Breakdown Table ───
function BreakdownSection({
  title,
  data,
  collapsed: initialCollapsed = false,
}: {
  title: string;
  data: Record<string, number>;
  collapsed?: boolean;
}) {
  const [collapsed, setCollapsed] = useState(initialCollapsed);
  const entries = Object.entries(data);
  const total = entries.reduce((sum, [, count]) => sum + count, 0);

  if (entries.length === 0) return null;

  return (
    <div style={{ marginBottom: 12 }}>
      <button
        onClick={() => setCollapsed(!collapsed)}
        style={{
          background: 'none',
          border: 'none',
          cursor: 'pointer',
          display: 'flex',
          alignItems: 'center',
          gap: 4,
          fontSize: 12,
          fontWeight: 600,
          color: '#2F2C27',
          padding: '4px 0',
          width: '100%',
        }}
      >
        <span style={{ transform: collapsed ? 'rotate(0deg)' : 'rotate(90deg)', transition: 'transform 0.15s', fontSize: 10 }}>▶</span>
        {title}
        <span style={{ color: '#9E9A94', fontWeight: 400, marginLeft: 'auto' }}>{entries.length}</span>
      </button>
      {!collapsed && (
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
          <tbody>
            {entries.map(([name, count]) => (
              <tr key={name} style={{ borderBottom: '1px solid #E2DFDA' }}>
                <td style={{ padding: '4px 0', color: '#4A4840' }}>{name}</td>
                <td style={{ padding: '4px 0', textAlign: 'right', fontFamily: 'monospace', color: '#2F2C27' }}>{count}</td>
                <td style={{ padding: '4px 0 4px 8px', textAlign: 'right', color: '#9E9A94', width: 50 }}>
                  {total > 0 ? `${((count / total) * 100).toFixed(1)}%` : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

// ─── Main Component ───
function UserMap({ dataUrl, googleMapsApiKey }: { dataUrl: string; googleMapsApiKey: string }) {
  const [mode, setMode] = useState<'users' | 'logins'>('users');
  const [data, setData] = useState<MapData | null>(null);
  const [loading, setLoading] = useState(true);

  const fetchData = useCallback(async (selectedMode: string) => {
    setLoading(true);
    try {
      const response = await fetch(`${dataUrl}?mode=${selectedMode}`);
      const json = await response.json();
      setData(json);
    } catch (e) {
      console.error('Failed to load map data:', e);
    } finally {
      setLoading(false);
    }
  }, [dataUrl]);

  useEffect(() => {
    fetchData(mode);
  }, [mode, fetchData]);

  return (
    <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
      {/* Left: Map */}
      <div style={{ flex: '2 1 600px', minHeight: 500 }}>
        {/* Mode toggle */}
        <div style={{ marginBottom: 8, display: 'flex', gap: 8, alignItems: 'center' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 13, cursor: 'pointer' }}>
            <input
              type="radio"
              name="map-mode"
              checked={mode === 'users'}
              onChange={() => setMode('users')}
            />
            User Locations
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 13, cursor: 'pointer' }}>
            <input
              type="radio"
              name="map-mode"
              checked={mode === 'logins'}
              onChange={() => setMode('logins')}
            />
            Login Locations
          </label>
          {loading && <span style={{ fontSize: 12, color: '#9E9A94', marginLeft: 8 }}>Loading...</span>}
        </div>

        {/* Map container */}
        <div style={{ height: 500, borderRadius: 6, overflow: 'hidden', border: '1px solid #C9C5C0' }}>
          {googleMapsApiKey ? (
            <APIProvider apiKey={googleMapsApiKey}>
              <Map
                defaultCenter={{ lat: 37.7749, lng: -122.4194 }}
                defaultZoom={9}
                mapId="user-map"
                gestureHandling="greedy"
                disableDefaultUI={false}
                style={{ width: '100%', height: '100%' }}
              >
                {data && <DeckGLOverlay points={data.points} />}
              </Map>
            </APIProvider>
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', background: '#f5f5f5', color: '#666', fontSize: 13 }}>
              Google Maps API key not configured. Add it to credentials as google.maps_api_key.
            </div>
          )}
        </div>
      </div>

      {/* Right: Breakdown */}
      <div style={{ flex: '1 1 280px', minWidth: 280 }}>
        <div style={{ background: 'white', border: '1px solid #C9C5C0', borderRadius: 6, padding: 16 }}>
          <h2 style={{ fontSize: 14, fontWeight: 600, marginBottom: 12, color: '#2F2C27', fontFamily: "'Fraunces', Georgia, serif" }}>
            Geographic Breakdown
          </h2>

          {data ? (
            <>
              <div style={{ fontSize: 12, color: '#7A7570', marginBottom: 12, padding: '8px 0', borderBottom: '1px solid #E2DFDA' }}>
                {data.breakdown.with_location.toLocaleString()} with location / {data.breakdown.total.toLocaleString()} total
                {data.breakdown.total > 0 && (
                  <span style={{ marginLeft: 8, color: '#9E9A94' }}>
                    ({((data.breakdown.with_location / data.breakdown.total) * 100).toFixed(0)}%)
                  </span>
                )}
              </div>

              {data.breakdown.by_city && (
                <BreakdownSection title="By City" data={data.breakdown.by_city} />
              )}
              {data.breakdown.by_county && (
                <BreakdownSection title="By County" data={data.breakdown.by_county} collapsed />
              )}
              {data.breakdown.by_state && (
                <BreakdownSection title="By State" data={data.breakdown.by_state} collapsed />
              )}
              {data.breakdown.by_country && (
                <BreakdownSection title="By Country" data={data.breakdown.by_country} collapsed />
              )}
            </>
          ) : loading ? (
            <p style={{ color: '#9E9A94', fontSize: 12 }}>Loading breakdown...</p>
          ) : (
            <p style={{ color: '#9E9A94', fontSize: 12 }}>No data available</p>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Auto-mount ───
function mountUserMap(containerId: string) {
  const container = document.getElementById(containerId);
  if (!container) return;

  const dataUrl = container.dataset.dataUrl || '';
  const googleMapsApiKey = container.dataset.googleMapsApiKey || '';

  const root = createRoot(container);
  root.render(<UserMap dataUrl={dataUrl} googleMapsApiKey={googleMapsApiKey} />);
}

function initUserMapComponents() {
  document.querySelectorAll('[data-react-component="UserMap"]').forEach((el) => {
    if (el.id && !el.hasAttribute('data-react-mounted')) {
      el.setAttribute('data-react-mounted', 'true');
      mountUserMap(el.id);
    }
  });
}

document.addEventListener('DOMContentLoaded', initUserMapComponents);
document.addEventListener('turbo:load', initUserMapComponents);
document.addEventListener('turbo:render', initUserMapComponents);

export { UserMap, mountUserMap };
