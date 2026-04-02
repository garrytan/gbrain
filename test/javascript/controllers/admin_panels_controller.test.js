import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Application } from '@hotwired/stimulus';
import AdminPanelsController from 'controllers/admin_panels_controller';

// ─── localStorage mock ────────────────────────────────────────

const store = {};
const localStorageMock = {
  getItem: vi.fn((k) => store[k] ?? null),
  setItem: vi.fn((k, v) => { store[k] = v; }),
  removeItem: vi.fn((k) => { delete store[k]; }),
  clear: vi.fn(() => { Object.keys(store).forEach((k) => delete store[k]); }),
};

// ─── Helpers ──────────────────────────────────────────────────

function getVar(name) {
  return document.documentElement.style.getPropertyValue(name);
}

let application;

function setupDOM() {
  document.body.innerHTML = `
    <div data-controller="admin-panels">
      <div data-admin-panels-target="leftHandle"
           data-action="pointerdown->admin-panels#startResize"
           data-side="left"></div>
      <div data-admin-panels-target="rightHandle"
           data-action="pointerdown->admin-panels#startResize"
           data-side="right"></div>
      <button data-admin-panels-target="rightToggle"
              data-action="click->admin-panels#toggleRight"></button>
    </div>
    <div id="adminChatPanel"></div>
  `;
}

// ─── Setup ────────────────────────────────────────────────────

beforeEach(async () => {
  Object.defineProperty(window, 'localStorage', { value: localStorageMock, writable: true, configurable: true });
  localStorageMock.clear();
  Object.keys(store).forEach((k) => delete store[k]);
  vi.clearAllMocks();

  // Desktop viewport
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query) => ({
      matches: false, // not mobile
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });

  document.body.className = '';
  document.documentElement.style.cssText = '';

  setupDOM();

  application = Application.start();
  application.register('admin-panels', AdminPanelsController);

  // Wait for Stimulus to connect
  await new Promise((r) => setTimeout(r, 10));
});

afterEach(() => {
  application?.stop();
  document.body.innerHTML = '';
});

// ─── Toggle left ──────────────────────────────────────────────

describe('toggleLeft', () => {
  it('collapses sidebar to 48px', () => {
    // Default state: expanded at 256px
    const btn = document.querySelector('[data-action*="toggleLeft"]');
    // No toggleLeft button in our DOM, so use the controller directly
    const controller = application.getControllerForElementAndIdentifier(
      document.querySelector('[data-controller="admin-panels"]'),
      'admin-panels'
    );
    controller.toggleLeft();

    expect(document.body.classList.contains('admin-sidebar-collapsed')).toBe(true);
    expect(getVar('--admin-sidebar-width')).toBe('48px');
    expect(localStorage.setItem).toHaveBeenCalledWith('admin-sidebar-collapsed', '1');
  });

  it('restores sidebar from collapsed', () => {
    const controller = application.getControllerForElementAndIdentifier(
      document.querySelector('[data-controller="admin-panels"]'),
      'admin-panels'
    );

    // Collapse first
    controller.toggleLeft();
    expect(document.body.classList.contains('admin-sidebar-collapsed')).toBe(true);

    // Restore
    controller.toggleLeft();
    expect(document.body.classList.contains('admin-sidebar-collapsed')).toBe(false);
    expect(getVar('--admin-sidebar-width')).toBe('256px');
  });
});

// ─── Toggle right ─────────────────────────────────────────────

describe('toggleRight', () => {
  it('opens chat panel to 400px', () => {
    const controller = application.getControllerForElementAndIdentifier(
      document.querySelector('[data-controller="admin-panels"]'),
      'admin-panels'
    );
    controller.toggleRight();

    expect(document.body.classList.contains('admin-chat-open')).toBe(true);
    expect(document.getElementById('adminChatPanel').classList.contains('open')).toBe(true);
    expect(getVar('--admin-chat-width')).toBe('400px');
    expect(localStorage.setItem).toHaveBeenCalledWith('admin-chat-panel-open', '1');
  });

  it('closes chat panel', () => {
    const controller = application.getControllerForElementAndIdentifier(
      document.querySelector('[data-controller="admin-panels"]'),
      'admin-panels'
    );

    controller.toggleRight(); // open
    controller.toggleRight(); // close

    expect(document.body.classList.contains('admin-chat-open')).toBe(false);
    expect(document.getElementById('adminChatPanel').classList.contains('open')).toBe(false);
    expect(getVar('--admin-chat-width')).toBe('0px');
  });
});

// ─── localStorage restore ─────────────────────────────────────

describe('localStorage restore', () => {
  it('restores sidebar width from localStorage', async () => {
    application.stop();
    store['admin-sidebar-width'] = '300';
    store['admin-sidebar-collapsed'] = '0';
    store['admin-chat-panel-open'] = '0';

    setupDOM();
    application = Application.start();
    application.register('admin-panels', AdminPanelsController);
    await new Promise((r) => setTimeout(r, 10));

    expect(getVar('--admin-sidebar-width')).toBe('300px');
  });

  it('defaults on NaN localStorage value', async () => {
    application.stop();
    store['admin-sidebar-width'] = 'garbage';
    store['admin-sidebar-collapsed'] = '0';

    setupDOM();
    application = Application.start();
    application.register('admin-panels', AdminPanelsController);
    await new Promise((r) => setTimeout(r, 10));

    expect(getVar('--admin-sidebar-width')).toBe('256px');
  });

  it('defaults chat width when stored value is below minimum', async () => {
    application.stop();
    store['admin-chat-panel-open'] = '1';
    store['admin-chat-width'] = '150'; // below 200px minimum

    setupDOM();
    application = Application.start();
    application.register('admin-panels', AdminPanelsController);
    await new Promise((r) => setTimeout(r, 10));

    expect(getVar('--admin-chat-width')).toBe('400px'); // default, not 150
  });

  it('restores chat open state', async () => {
    application.stop();
    store['admin-chat-panel-open'] = '1';
    store['admin-chat-width'] = '500';

    setupDOM();
    application = Application.start();
    application.register('admin-panels', AdminPanelsController);
    await new Promise((r) => setTimeout(r, 10));

    expect(getVar('--admin-chat-width')).toBe('500px');
    expect(document.body.classList.contains('admin-chat-open')).toBe(true);
    expect(document.getElementById('adminChatPanel').classList.contains('open')).toBe(true);
  });
});

// ─── Cmd+K ────────────────────────────────────────────────────

describe('Cmd+K shortcut', () => {
  it('toggles right panel on Cmd+K', () => {
    const event1 = new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true });
    document.dispatchEvent(event1);

    expect(document.body.classList.contains('admin-chat-open')).toBe(true);
    expect(document.getElementById('adminChatPanel').classList.contains('open')).toBe(true);

    const event2 = new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true });
    document.dispatchEvent(event2);

    expect(document.body.classList.contains('admin-chat-open')).toBe(false);
  });

  it('does not toggle on plain K (no modifier)', () => {
    const event = new KeyboardEvent('keydown', { key: 'k', bubbles: true });
    document.dispatchEvent(event);
    expect(document.body.classList.contains('admin-chat-open')).toBe(false);
  });
});
