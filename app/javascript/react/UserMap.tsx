import React, { useState, useEffect, useCallback, useRef } from 'react';
import { mountReactComponent } from './shared/reactMount';
import { APIProvider, Map, useMap } from '@vis.gl/react-google-maps';
import { GoogleMapsOverlay } from '@deck.gl/google-maps';
import { HeatmapLayer } from '@deck.gl/aggregation-layers';

interface Point {
  lat: number;
  lng: number;
}

interface Breakdown {
  by_district?: Record<string, number>;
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

interface BoundsUser {
  id: number;
  name: string;
  email: string;
  membership_status: string | null;
  city: string | null;
  supervisor_district: number | null;
  url: string;
}

interface Bounds {
  north: number;
  south: number;
  east: number;
  west: number;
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

// ─── Bounding Box Drawing Manager ───
//
//  clearRef (from parent)
//       │
//       ▼
//  clearRef.current = () => {
//    remove rectangle from map
//    clear bounds_changed listener
//    clear debounce timer
//  }
//
//  rectanglecomplete ──→ clear old rect/listener/timer
//                        store new rectangle
//                        extractBounds() immediately
//                        add bounds_changed with 300ms debounce
//
function BoundingBoxDrawer({ onBoundsSelected, clearRef }: {
  onBoundsSelected: (bounds: Bounds) => void;
  clearRef: React.MutableRefObject<(() => void) | null>;
}) {
  const map = useMap();
  const rectangleRef = useRef<google.maps.Rectangle | null>(null);
  const boundsChangedListenerRef = useRef<google.maps.MapsEventListener | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onBoundsSelectedRef = useRef(onBoundsSelected);

  // Keep callback ref in sync without re-running the main effect
  useEffect(() => {
    onBoundsSelectedRef.current = onBoundsSelected;
  }, [onBoundsSelected]);

  useEffect(() => {
    if (!map || !google.maps.drawing) return;

    // Helper: clean up current rectangle, listener, and debounce timer
    const clearCurrentRect = () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      if (boundsChangedListenerRef.current) {
        google.maps.event.removeListener(boundsChangedListenerRef.current);
        boundsChangedListenerRef.current = null;
      }
      if (rectangleRef.current) {
        rectangleRef.current.setMap(null);
        rectangleRef.current = null;
      }
    };

    // Expose clear function to parent via ref
    clearRef.current = clearCurrentRect;

    const drawingManager = new google.maps.drawing.DrawingManager({
      drawingMode: null,
      drawingControl: true,
      drawingControlOptions: {
        position: google.maps.ControlPosition.TOP_CENTER,
        drawingModes: [google.maps.drawing.OverlayType.RECTANGLE],
      },
      rectangleOptions: {
        fillColor: '#3B82F6',
        fillOpacity: 0.15,
        strokeColor: '#3B82F6',
        strokeWeight: 2,
        editable: true,
        draggable: true,
      },
    });

    drawingManager.setMap(map);

    const listener = google.maps.event.addListener(
      drawingManager,
      'rectanglecomplete',
      (rectangle: google.maps.Rectangle) => {
        // Clean up previous rectangle + listener + timer
        clearCurrentRect();
        rectangleRef.current = rectangle;

        // Switch back to hand mode after drawing
        drawingManager.setDrawingMode(null);

        const extractBounds = () => {
          const b = rectangle.getBounds();
          if (!b) return;
          const ne = b.getNorthEast();
          const sw = b.getSouthWest();
          onBoundsSelectedRef.current({
            north: ne.lat(),
            south: sw.lat(),
            east: ne.lng(),
            west: sw.lng(),
          });
        };

        // Fire immediately on initial draw (no debounce)
        extractBounds();

        // Re-query when rectangle is edited or dragged (debounced 300ms)
        boundsChangedListenerRef.current = google.maps.event.addListener(
          rectangle,
          'bounds_changed',
          () => {
            if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
            debounceTimerRef.current = setTimeout(extractBounds, 300);
          }
        );
      }
    );

    return () => {
      clearRef.current = null;
      google.maps.event.removeListener(listener);
      clearCurrentRect();
      drawingManager.setMap(null);
    };
  }, [map, clearRef]);

  return null;
}

// ─── Status Badge ───
function StatusBadge({ status }: { status: string | null }) {
  const colors: Record<string, { bg: string; text: string }> = {
    active: { bg: '#DEF7EC', text: '#03543F' },
    applied: { bg: '#FEF3C7', text: '#92400E' },
    approved: { bg: '#DBEAFE', text: '#1E40AF' },
    draft: { bg: '#F3F4F6', text: '#6B7280' },
  };
  const label = status || 'none';
  const style = colors[label] || { bg: '#F3F4F6', text: '#6B7280' };

  return (
    <span style={{
      fontSize: 11,
      padding: '2px 6px',
      borderRadius: 4,
      background: style.bg,
      color: style.text,
      fontWeight: 500,
      whiteSpace: 'nowrap',
    }}>
      {label === 'active' ? 'Member' : label.charAt(0).toUpperCase() + label.slice(1)}
    </span>
  );
}

// ─── User Panel (below map, shown when bounding box is active) ───
function UserPanel({ users, total, loading, error, onClear }: {
  users: BoundsUser[];
  total: number;
  loading: boolean;
  error: boolean;
  onClear: () => void;
}) {
  if (loading) {
    return (
      <div style={{ marginTop: 12, padding: 16, background: 'white', border: '1px solid #C9C5C0', borderRadius: 6 }}>
        <span style={{ fontSize: 13, color: '#9E9A94' }}>Loading users in selected area...</span>
      </div>
    );
  }

  if (error) {
    return (
      <div style={{ marginTop: 12, padding: 16, background: 'white', border: '1px solid #C9C5C0', borderRadius: 6 }}>
        <span style={{ fontSize: 13, color: '#DC2626' }}>Failed to load users. Try again.</span>
        <button onClick={onClear} style={{ marginLeft: 12, fontSize: 12, color: '#9E9A94', background: 'none', border: 'none', cursor: 'pointer', textDecoration: 'underline' }}>
          Clear selection
        </button>
      </div>
    );
  }

  return (
    <div style={{ marginTop: 12, background: 'white', border: '1px solid #C9C5C0', borderRadius: 6, padding: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
        <span style={{ fontSize: 13, fontWeight: 600, color: '#2F2C27' }}>
          {total === 0 ? 'No users in selected area' : `${total} user${total !== 1 ? 's' : ''} in selected area`}
        </span>
        <button
          onClick={onClear}
          style={{ fontSize: 12, color: '#9E9A94', background: 'none', border: 'none', cursor: 'pointer', textDecoration: 'underline' }}
        >
          Clear selection
        </button>
      </div>

      {users.length > 0 && (
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
          <thead>
            <tr style={{ borderBottom: '2px solid #E2DFDA' }}>
              <th style={{ padding: '4px 0', textAlign: 'left', color: '#7A7570', fontWeight: 500 }}>User</th>
              <th style={{ padding: '4px 0', textAlign: 'left', color: '#7A7570', fontWeight: 500 }}>Status</th>
              <th style={{ padding: '4px 0', textAlign: 'left', color: '#7A7570', fontWeight: 500 }}>Location</th>
            </tr>
          </thead>
          <tbody>
            {users.map((user) => (
              <tr key={user.id} style={{ borderBottom: '1px solid #E2DFDA' }}>
                <td style={{ padding: '6px 0' }}>
                  <a href={user.url} style={{ color: '#2F2C27', textDecoration: 'none', fontWeight: 500 }}>
                    {user.name}
                  </a>
                  <div style={{ color: '#9E9A94', fontSize: 11 }}>{user.email}</div>
                </td>
                <td style={{ padding: '6px 0' }}>
                  <StatusBadge status={user.membership_status} />
                </td>
                <td style={{ padding: '6px 0', color: '#4A4840' }}>
                  {[user.city, user.supervisor_district ? `D${user.supervisor_district}` : null].filter(Boolean).join(', ') || '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {total > users.length && (
        <div style={{ marginTop: 8, fontSize: 12, color: '#9E9A94' }}>
          Showing {users.length} of {total} users
        </div>
      )}
    </div>
  );
}

// ─── Breakdown Table ───
function BreakdownSection({
  title,
  data,
  filterParam,
  displayPrefix,
  collapsed: initialCollapsed = false,
}: {
  title: string;
  data: Record<string, number>;
  filterParam: string;
  displayPrefix?: string;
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
                <td style={{ padding: '4px 0' }}>
                  <a
                    href={`/admin/users?${filterParam}=${encodeURIComponent(name)}`}
                    style={{ color: '#4A4840', textDecoration: 'none' }}
                    onMouseEnter={(e) => { e.currentTarget.style.textDecoration = 'underline'; }}
                    onMouseLeave={(e) => { e.currentTarget.style.textDecoration = 'none'; }}
                  >
                    {displayPrefix ? `${displayPrefix}${name}` : name}
                  </a>
                </td>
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

  // Bounding box state
  const [selectedBounds, setSelectedBounds] = useState<Bounds | null>(null);
  const [boundedUsers, setBoundedUsers] = useState<BoundsUser[]>([]);
  const [boundsTotal, setBoundsTotal] = useState(0);
  const [boundsFetching, setBoundsFetching] = useState(false);
  const [boundsError, setBoundsError] = useState(false);
  const clearMapRectangleRef = useRef<(() => void) | null>(null);

  const fetchData = useCallback(async (selectedMode: string) => {
    setLoading(true);
    try {
      const response = await fetch(`${dataUrl}?mode=${selectedMode}`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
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

  // Fetch users when bounding box changes
  useEffect(() => {
    if (!selectedBounds) return;

    const controller = new AbortController();
    setBoundsFetching(true);
    setBoundsError(false);

    const boundsUrl = dataUrl.replace('/data', '/users_in_bounds');
    const params = new URLSearchParams({
      north: String(selectedBounds.north),
      south: String(selectedBounds.south),
      east: String(selectedBounds.east),
      west: String(selectedBounds.west),
      mode,
    });

    fetch(`${boundsUrl}?${params}`, { signal: controller.signal })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then((json) => {
        setBoundedUsers(json.users);
        setBoundsTotal(json.total);
        setBoundsFetching(false);
      })
      .catch((err) => {
        if (err.name !== 'AbortError') {
          console.error('Failed to fetch users in bounds:', err);
          setBoundsError(true);
          setBoundsFetching(false);
        }
      });

    return () => controller.abort();
  }, [selectedBounds, dataUrl, mode]);

  // Clear bounding box state on mode change
  const handleModeChange = (newMode: 'users' | 'logins') => {
    clearMapRectangleRef.current?.();
    setSelectedBounds(null);
    setBoundedUsers([]);
    setBoundsTotal(0);
    setBoundsError(false);
    setMode(newMode);
  };

  const handleClearBounds = useCallback(() => {
    clearMapRectangleRef.current?.();
    setSelectedBounds(null);
    setBoundedUsers([]);
    setBoundsTotal(0);
    setBoundsError(false);
  }, []);

  const handleBoundsSelected = useCallback((bounds: Bounds) => {
    setSelectedBounds(bounds);
  }, []);

  return (
    <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
      {/* Left: Map + User Panel */}
      <div style={{ flex: '2 1 600px', minHeight: 500 }}>
        {/* Mode toggle */}
        <div style={{ marginBottom: 8, display: 'flex', gap: 8, alignItems: 'center' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 13, cursor: 'pointer' }}>
            <input
              type="radio"
              name="map-mode"
              checked={mode === 'users'}
              onChange={() => handleModeChange('users')}
            />
            Members
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 13, cursor: 'pointer' }}>
            <input
              type="radio"
              name="map-mode"
              checked={mode === 'logins'}
              onChange={() => handleModeChange('logins')}
            />
            Login Locations
          </label>
          {loading && <span style={{ fontSize: 12, color: '#9E9A94', marginLeft: 8 }}>Loading...</span>}
          <span style={{ fontSize: 11, color: '#9E9A94', marginLeft: 'auto' }}>
            Draw a rectangle to see users in an area
          </span>
        </div>

        {/* Map container */}
        <div style={{ height: 500, borderRadius: 6, overflow: 'hidden', border: '1px solid #C9C5C0' }}>
          {googleMapsApiKey ? (
            <APIProvider apiKey={googleMapsApiKey} libraries={['drawing']}>
              <Map
                defaultCenter={{ lat: 37.7749, lng: -122.4194 }}
                defaultZoom={9}
                mapId="user-map"
                gestureHandling="greedy"
                disableDefaultUI={false}
                style={{ width: '100%', height: '100%' }}
              >
                {data && <DeckGLOverlay points={data.points} />}
                <BoundingBoxDrawer
                  onBoundsSelected={handleBoundsSelected}
                  clearRef={clearMapRectangleRef}
                />
              </Map>
            </APIProvider>
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', background: '#f5f5f5', color: '#666', fontSize: 13 }}>
              Google Maps API key not configured. Add it to credentials as google.maps_api_key.
            </div>
          )}
        </div>

        {/* User panel (shown when bounding box is active) */}
        {(selectedBounds || boundsFetching) && (
          <UserPanel
            users={boundedUsers}
            total={boundsTotal}
            loading={boundsFetching}
            error={boundsError}
            onClear={handleClearBounds}
          />
        )}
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

              {data.breakdown.by_district && (
                <BreakdownSection title="By District" data={data.breakdown.by_district} filterParam="district" displayPrefix="D" />
              )}
              {data.breakdown.by_city && (
                <BreakdownSection title="By City" data={data.breakdown.by_city} filterParam="city" />
              )}
              {data.breakdown.by_county && (
                <BreakdownSection title="By County" data={data.breakdown.by_county} filterParam="county" collapsed />
              )}
              {data.breakdown.by_state && (
                <BreakdownSection title="By State" data={data.breakdown.by_state} filterParam="state" collapsed />
              )}
              {data.breakdown.by_country && (
                <BreakdownSection title="By Country" data={data.breakdown.by_country} filterParam="country" collapsed />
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

  mountReactComponent(container, <UserMap dataUrl={dataUrl} googleMapsApiKey={googleMapsApiKey} />, 'UserMap');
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
