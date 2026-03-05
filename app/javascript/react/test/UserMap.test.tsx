import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';

// Mock Google Maps components — they require a browser environment with GL support
vi.mock('@vis.gl/react-google-maps', () => ({
  APIProvider: ({ children }: { children: React.ReactNode }) => <div data-testid="api-provider">{children}</div>,
  Map: ({ children }: { children: React.ReactNode }) => <div data-testid="google-map">{children}</div>,
  useMap: () => null,
}));

vi.mock('@deck.gl/google-maps', () => ({
  GoogleMapsOverlay: vi.fn().mockImplementation(() => ({
    setMap: vi.fn(),
  })),
}));

vi.mock('@deck.gl/aggregation-layers', () => ({
  HeatmapLayer: vi.fn(),
}));

import { UserMap } from '../UserMap';

const mockData = {
  points: [
    { lat: 37.7749, lng: -122.4194 },
    { lat: 37.8044, lng: -122.2712 },
  ],
  breakdown: {
    by_district: { '5': 87, '6': 72 },
    by_city: { 'San Francisco': 150, 'Oakland': 30, 'Berkeley': 20 },
    by_county: { 'San Francisco County': 150, 'Alameda County': 50 },
    by_state: { 'California': 190, 'New York': 10 },
    by_country: { 'US': 195, 'UK': 5 },
    total: 250,
    with_location: 200,
  },
};

describe('UserMap', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(mockData),
    });
  });

  it('renders mode toggle radio buttons', async () => {
    render(<UserMap dataUrl="/admin/user_map/data" googleMapsApiKey="test-key" />);

    expect(screen.getByLabelText('Members')).toBeInTheDocument();
    expect(screen.getByLabelText('Login Locations')).toBeInTheDocument();
  });

  it('fetches data on mount with mode=users', async () => {
    render(<UserMap dataUrl="/admin/user_map/data" googleMapsApiKey="test-key" />);

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith('/admin/user_map/data?mode=users');
    });
  });

  it('displays geographic breakdown after data loads', async () => {
    render(<UserMap dataUrl="/admin/user_map/data" googleMapsApiKey="test-key" />);

    await waitFor(() => {
      expect(screen.getByText('Geographic Breakdown')).toBeInTheDocument();
    });

    // Should show totals
    expect(screen.getByText(/200 with location/)).toBeInTheDocument();
    expect(screen.getByText(/250 total/)).toBeInTheDocument();

    // Should show city breakdown
    expect(screen.getByText('San Francisco')).toBeInTheDocument();
    expect(screen.getByText('150')).toBeInTheDocument();
  });

  it('switches to logins mode on radio click', async () => {
    render(<UserMap dataUrl="/admin/user_map/data" googleMapsApiKey="test-key" />);

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith('/admin/user_map/data?mode=users');
    });

    const loginRadio = screen.getByLabelText('Login Locations');
    fireEvent.click(loginRadio);

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith('/admin/user_map/data?mode=logins');
    });
  });

  it('shows fallback when no API key', async () => {
    render(<UserMap dataUrl="/admin/user_map/data" googleMapsApiKey="" />);

    await waitFor(() => {
      expect(screen.getByText(/Google Maps API key not configured/)).toBeInTheDocument();
    });
  });

  it('renders map when API key is provided', async () => {
    render(<UserMap dataUrl="/admin/user_map/data" googleMapsApiKey="test-key" />);

    await waitFor(() => {
      expect(screen.getByTestId('api-provider')).toBeInTheDocument();
      expect(screen.getByTestId('google-map')).toBeInTheDocument();
    });
  });

  // ─── Breakdown rows are clickable links ───

  it('renders city breakdown rows as links', async () => {
    render(<UserMap dataUrl="/admin/user_map/data" googleMapsApiKey="test-key" />);

    await waitFor(() => {
      expect(screen.getByText('San Francisco')).toBeInTheDocument();
    });

    const sfLink = screen.getByText('San Francisco').closest('a');
    expect(sfLink).toBeInTheDocument();
    expect(sfLink).toHaveAttribute('href', '/admin/users?city=San%20Francisco');

    const oaklandLink = screen.getByText('Oakland').closest('a');
    expect(oaklandLink).toBeInTheDocument();
    expect(oaklandLink).toHaveAttribute('href', '/admin/users?city=Oakland');
  });

  // ─── District breakdown ───

  it('renders district breakdown section with D prefix', async () => {
    render(<UserMap dataUrl="/admin/user_map/data" googleMapsApiKey="test-key" />);

    await waitFor(() => {
      expect(screen.getByText('By District')).toBeInTheDocument();
    });

    // Districts should show with D prefix
    expect(screen.getByText('D5')).toBeInTheDocument();
    expect(screen.getByText('D6')).toBeInTheDocument();

    // District links should use ?district= param
    const d5Link = screen.getByText('D5').closest('a');
    expect(d5Link).toHaveAttribute('href', '/admin/users?district=5');
  });

  it('renders county breakdown rows as links', async () => {
    render(<UserMap dataUrl="/admin/user_map/data" googleMapsApiKey="test-key" />);

    await waitFor(() => {
      expect(screen.getByText('By County')).toBeInTheDocument();
    });

    // County is collapsed by default — expand it
    fireEvent.click(screen.getByText('By County'));

    await waitFor(() => {
      expect(screen.getByText('San Francisco County')).toBeInTheDocument();
    });

    const countyLink = screen.getByText('San Francisco County').closest('a');
    expect(countyLink).toHaveAttribute('href', '/admin/users?county=San%20Francisco%20County');
  });

  // ─── Bounding box hint ───

  it('shows bounding box instruction text', async () => {
    render(<UserMap dataUrl="/admin/user_map/data" googleMapsApiKey="test-key" />);

    await waitFor(() => {
      expect(screen.getByText(/Draw a rectangle to see users/)).toBeInTheDocument();
    });
  });
});
