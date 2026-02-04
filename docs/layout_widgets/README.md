# Layout Widgets

Reusable UI components for consistent design across the application.

## Available Components

| Component | File | Description |
|-----------|------|-------------|
| [Tabs](tabs.md) | `app/views/shared/_tabs.html.erb` | Server-side tab navigation with URL param switching |

## Design Principles

1. **Server-side first** - Components work without JavaScript where possible
2. **URL persistence** - State is encoded in URL params for shareability
3. **Mobile responsive** - All components adapt to small screens
4. **Accessible** - Proper ARIA attributes and keyboard navigation
5. **Tailwind classes** - Styles defined in `app/assets/tailwind/application.css` under `@layer components`

## Adding New Widgets

1. Create partial in `app/views/shared/`
2. Add styles to `app/assets/tailwind/application.css` in `@layer components`
3. Document in `docs/layout_widgets/`
4. Update this README
