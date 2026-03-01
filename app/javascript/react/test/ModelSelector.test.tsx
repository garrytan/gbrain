import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ModelSelector, getDefaultSelection } from '../ModelSelector';

describe('ModelSelector', () => {
  it('renders model dropdown for admin', () => {
    render(<ModelSelector isAdmin={true} onChange={vi.fn()} />);
    expect(screen.getByTestId('model-selector')).toBeInTheDocument();
    expect(screen.getByLabelText('Model')).toBeInTheDocument();
    expect(screen.getByLabelText('Thinking mode')).toBeInTheDocument();
  });

  it('does not render for non-admin', () => {
    render(<ModelSelector isAdmin={false} onChange={vi.fn()} />);
    expect(screen.queryByTestId('model-selector')).not.toBeInTheDocument();
  });

  it('default model is sonnet', () => {
    render(<ModelSelector isAdmin={true} onChange={vi.fn()} />);
    const select = screen.getByLabelText('Model') as HTMLSelectElement;
    expect(select.value).toBe('sonnet');
  });

  it('default thinking is adaptive', () => {
    render(<ModelSelector isAdmin={true} onChange={vi.fn()} />);
    const select = screen.getByLabelText('Thinking mode') as HTMLSelectElement;
    expect(select.value).toBe('adaptive');
  });

  it('changing model calls onChange with new selection', () => {
    const onChange = vi.fn();
    render(<ModelSelector isAdmin={true} onChange={onChange} />);
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'opus' } });
    expect(onChange).toHaveBeenCalledWith({ model: 'opus', thinkingMode: 'adaptive' });
  });

  it('changing thinking mode calls onChange with new selection', () => {
    const onChange = vi.fn();
    render(<ModelSelector isAdmin={true} onChange={onChange} />);
    fireEvent.change(screen.getByLabelText('Thinking mode'), { target: { value: 'extended' } });
    expect(onChange).toHaveBeenCalledWith({ model: 'sonnet', thinkingMode: 'extended' });
  });

  it('getDefaultSelection returns sonnet/adaptive', () => {
    expect(getDefaultSelection()).toEqual({ model: 'sonnet', thinkingMode: 'adaptive' });
  });
});
