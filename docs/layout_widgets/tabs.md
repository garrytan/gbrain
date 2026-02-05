# Tabs Component

Server-side tab navigation with URL param switching. Tabs reload the page on click, preserving state in the URL.

## Quick Start

```erb
<%# Define tabs %>
<% tabs = [
  { id: "content", label: "Content", active: params[:tab].blank? || params[:tab] == "content" },
  { id: "settings", label: "Settings", active: params[:tab] == "settings" },
  { id: "logs", label: "Logs", active: params[:tab] == "logs" }
] %>

<%# Render tab navigation %>
<%= render "shared/tabs", tabs: tabs %>

<%# Tab panes %>
<div class="tab-pane <%= 'active' if tabs[0][:active] %>">
  Content tab content
</div>
<div class="tab-pane <%= 'active' if tabs[1][:active] %>">
  Settings tab content
</div>
<div class="tab-pane <%= 'active' if tabs[2][:active] %>">
  Logs tab content
</div>
```

## Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `tabs` | Array | **required** | Array of tab objects |
| `param_name` | String | `"tab"` | URL parameter name |
| `size` | String | `"md"` | Tab size: `"sm"`, `"md"`, `"lg"` |
| `class` | String | `nil` | Additional CSS classes for nav |

### Tab Object Properties

| Property | Type | Required | Description |
|----------|------|----------|-------------|
| `id` | String | Yes | URL param value |
| `label` | String | Yes | Display text |
| `active` | Boolean | Yes | Whether tab is currently active |
| `disabled` | Boolean | No | Disable the tab |
| `count` | Integer | No | Badge count to display |

## Examples

### With counts

```erb
<% tabs = [
  { id: "all", label: "All", active: true, count: 42 },
  { id: "pending", label: "Pending", active: false, count: 5 }
] %>
<%= render "shared/tabs", tabs: tabs %>
```

### Different sizes

```erb
<%# Small tabs %>
<%= render "shared/tabs", tabs: tabs, size: "sm" %>

<%# Large tabs %>
<%= render "shared/tabs", tabs: tabs, size: "lg" %>
```

### Custom URL param

```erb
<%# Uses ?view=content instead of ?tab=content %>
<%= render "shared/tabs", tabs: tabs, param_name: "view" %>
```

### Disabled tab

```erb
<% tabs = [
  { id: "content", label: "Content", active: true },
  { id: "advanced", label: "Advanced", active: false, disabled: true }
] %>
```

## Responsive Behavior

**Desktop (>640px):**
- Horizontal tabs with bottom border
- Active tab has colored bottom border

**Mobile (<640px):**
- Vertical stacked tabs
- Full-width buttons
- Active tab has left border accent

## CSS Classes

All tab styles are in `app/assets/tailwind/application.css`:

| Class | Description |
|-------|-------------|
| `.tabs` | Container for tab navigation |
| `.tab` | Individual tab link |
| `.tab--active` | Active tab state |
| `.tab--disabled` | Disabled tab state |
| `.tabs--sm` | Small tab variant |
| `.tabs--lg` | Large tab variant |
| `.tab-pane` | Tab content container |
| `.tab-pane.active` | Visible tab content |

## Accessibility

- Uses `role="tablist"` and `role="tab"` attributes
- `aria-selected` indicates active tab
- `tabindex="-1"` on disabled tabs
- Keyboard accessible (Tab/Enter to navigate)

## Usage in Codebase

- `app/views/admin/posts/edit.html.erb` - Post edit page with 3 tabs
