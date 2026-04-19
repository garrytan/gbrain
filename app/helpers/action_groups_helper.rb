module ActionGroupsHelper
  URL_REGEX = %r{https?://[^\s<]+}

  def linkify_join_info(text)
    escaped = ERB::Util.html_escape(text.to_s)
    linked = escaped.gsub(URL_REGEX) do |url|
      %(<a href="#{url}" target="_blank" rel="noopener" class="text-bridge underline break-all">#{url}</a>)
    end
    linked.html_safe
  end
end
