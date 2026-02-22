import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import DeliveryTimeline from '../shared/DeliveryTimeline';
import type { DeliveryEvent } from '../shared/DeliveryTimeline';

describe('DeliveryTimeline', () => {
  it('renders em dash for empty events', () => {
    render(<DeliveryTimeline events={[]} />);
    expect(screen.getByText('\u2014')).toBeInTheDocument();
  });

  it('renders em dash for undefined events', () => {
    render(<DeliveryTimeline events={undefined as any} />);
    expect(screen.getByText('\u2014')).toBeInTheDocument();
  });

  it('renders delivered event', () => {
    const events: DeliveryEvent[] = [
      { event_type: 'delivered', at: '2026-02-21T15:02:00Z' },
    ];
    render(<DeliveryTimeline events={events} />);
    const timeline = screen.getByTestId('delivery-timeline');
    expect(timeline.textContent).toContain('Delivered');
    expect(timeline.textContent).toContain('\u2713');
  });

  it('renders full delivery chain: delivered -> opened -> clicked', () => {
    const events: DeliveryEvent[] = [
      { event_type: 'delivered', at: '2026-02-21T15:02:00Z' },
      { event_type: 'opened', at: '2026-02-21T15:05:00Z' },
      { event_type: 'clicked', at: '2026-02-21T15:06:00Z' },
      { event_type: 'clicked', at: '2026-02-21T15:07:00Z' },
    ];
    render(<DeliveryTimeline events={events} />);
    const timeline = screen.getByTestId('delivery-timeline');
    expect(timeline.textContent).toContain('Delivered');
    expect(timeline.textContent).toContain('Opened');
    expect(timeline.textContent).toContain('Clicked 2x');
  });

  it('renders bounced event in red', () => {
    const events: DeliveryEvent[] = [
      { event_type: 'bounced', at: '2026-02-21T15:02:00Z' },
    ];
    render(<DeliveryTimeline events={events} />);
    const timeline = screen.getByTestId('delivery-timeline');
    expect(timeline.textContent).toContain('Bounced');
    expect(timeline.textContent).toContain('\u2717');
  });

  it('renders complained event as bounced', () => {
    const events: DeliveryEvent[] = [
      { event_type: 'complained', at: '2026-02-21T15:02:00Z' },
    ];
    render(<DeliveryTimeline events={events} />);
    const timeline = screen.getByTestId('delivery-timeline');
    expect(timeline.textContent).toContain('Bounced');
  });

  it('renders sent-only as fallback', () => {
    const events: DeliveryEvent[] = [
      { event_type: 'sent', at: '2026-02-21T15:00:00Z' },
    ];
    render(<DeliveryTimeline events={events} />);
    const timeline = screen.getByTestId('delivery-timeline');
    expect(timeline.textContent).toContain('Sent');
  });

  it('applies custom className', () => {
    const events: DeliveryEvent[] = [
      { event_type: 'delivered', at: '2026-02-21T15:02:00Z' },
    ];
    render(<DeliveryTimeline events={events} className="mt-2" />);
    const timeline = screen.getByTestId('delivery-timeline');
    expect(timeline.className).toContain('mt-2');
  });
});
