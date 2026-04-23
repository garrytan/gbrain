module TabsHelper
  def render_tabs(&block)
    builder = TabsBuilder.new(request.path)
    yield builder
    content_tag(:nav, class: "tabs", role: "tablist") do
      safe_join(builder.entries.map { |e| render_tab_entry(e) })
    end
  end

  private

  def render_tab_entry(entry)
    link_to(
      entry[:label],
      entry[:url],
      class: "tab#{' tab--active' if entry[:active]}",
      role: "tab",
      "aria-selected": entry[:active].to_s,
      tabindex: 0,
    )
  end

  class TabsBuilder
    attr_reader :entries

    def initialize(current_path)
      @current_path = current_path
      @entries = []
    end

    def tab(label, url)
      @entries << { label: label, url: url, active: active?(url) }
      nil
    end

    private

    def active?(url)
      path = URI.parse(url).path
      @current_path == path || @current_path.start_with?("#{path}/")
    rescue URI::InvalidURIError
      false
    end
  end
end
