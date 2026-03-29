module ChatTools
  class CorpusSearchTool < BaseTool
    def self.name
      "corpus_search"
    end

    def self.description
      "Search Captain newspaper datasets and Exa web search for all articles by a writer. " \
      "Searches EXTERNAL sources (not our DB). Use to build a complete corpus for investigation."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          writer_name: {
            type: "string",
            description: "Writer name to search for (e.g., 'Jill Tucker')"
          },
          datasets: {
            type: "string",
            description: "Comma-separated Captain datasets or group: 'bay_area', 'california', 'national', or specific like 'sfchronicle,sfstandard'. Default: all."
          },
          include_exa: {
            type: "boolean",
            description: "Also search Exa web search (default: true)"
          },
          limit_per_dataset: {
            type: "integer",
            description: "Max results per Captain dataset (1-50, default: 20)"
          }
        },
        required: ["writer_name"]
      }
    end

    def self.examples
      [
        { input: { writer_name: "Jill Tucker" }, description: "Search all sources for Jill Tucker articles" },
        { input: { writer_name: "Joe Eskenazi", datasets: "bay_area" }, description: "Search Bay Area papers for Joe Eskenazi" }
      ]
    end

    def call(input)
      return "This tool is only available to admin users." unless user.admin?

      writer_name = (input["writer_name"] || input[:writer_name]).to_s.strip
      return "Please provide a writer name." if writer_name.blank?

      datasets_param = (input["datasets"] || input[:datasets]).to_s.strip.presence
      include_exa = input.key?("include_exa") ? input["include_exa"] : (input.key?(:include_exa) ? input[:include_exa] : true)
      limit_per = (input["limit_per_dataset"] || input[:limit_per_dataset] || 20).to_i.clamp(1, 50)

      results = { captain: [], exa: [], errors: [] }

      # Captain search
      if CaptainService.available?
        dataset_names = resolve_datasets(datasets_param)
        dataset_names.each do |ds|
          captain_results = CaptainService.search(ds, writer_name, limit: limit_per,
            caller_name: "corpus_search", caller_context: "investigation")
          if captain_results[:results]
            captain_results[:results].each do |r|
              results[:captain] << {
                title: r[:title],
                url: r[:url],
                date: r[:date],
                dataset: ds,
                author: r[:author]
              }
            end
          end
        rescue CaptainService::Error => e
          results[:errors] << "Captain #{ds}: #{e.message}"
        end
      else
        results[:errors] << "Captain API not configured"
      end

      # Exa web search
      if include_exa && defined?(WebSearchService) && WebSearchService.available?
        begin
          exa_results = WebSearchService.search("#{writer_name} articles", num_results: 10)
          if exa_results[:results]
            exa_results[:results].each do |r|
              results[:exa] << {
                title: r[:title],
                url: r[:url],
                date: r[:published_date]
              }
            end
          end
        rescue => e
          results[:errors] << "Exa: #{e.message}"
        end
      end

      # Check which URLs already exist in our DB
      all_urls = (results[:captain].map { |r| r[:url] } + results[:exa].map { |r| r[:url] }).compact.uniq
      existing_urls = ContentSource.where(source_url: all_urls.map { |u| ContentSource.canonicalize_url(u) }).pluck(:source_url).to_set

      format_results(writer_name, results, existing_urls)
    rescue => e
      Rails.logger.error("[CORPUS_SEARCH] error=#{e.class}: #{e.message}")
      "Error searching corpus: #{e.message}"
    end

    private

    def resolve_datasets(param)
      return CaptainService::DATASETS.values.uniq if param.blank?

      group = CaptainService::DATASET_GROUPS[param.to_sym]
      return group if group

      param.split(",").map(&:strip)
    end

    def format_results(writer_name, results, existing_urls)
      captain_count = results[:captain].size
      exa_count = results[:exa].size
      total = captain_count + exa_count

      output = "## Corpus Search: #{writer_name}\n\n"
      output << "Found **#{total}** articles (#{captain_count} Captain, #{exa_count} Exa)\n\n"

      if results[:errors].any?
        output << "**Warnings:** #{results[:errors].join('; ')}\n\n"
      end

      if results[:captain].any?
        output << "### Captain Results (#{captain_count})\n\n"
        results[:captain].each do |r|
          status = existing_urls.include?(ContentSource.canonicalize_url(r[:url])) ? "[IN DB]" : "[NEW]"
          output << "- #{status} **#{r[:title] || 'Untitled'}** (#{r[:dataset]}, #{r[:date] || 'no date'})\n"
          output << "  #{r[:url]}\n"
        end
        output << "\n"
      end

      if results[:exa].any?
        output << "### Exa Results (#{exa_count})\n\n"
        results[:exa].each do |r|
          status = existing_urls.include?(ContentSource.canonicalize_url(r[:url])) ? "[IN DB]" : "[NEW]"
          output << "- #{status} **#{r[:title] || 'Untitled'}** (#{r[:date] || 'no date'})\n"
          output << "  #{r[:url]}\n"
        end
        output << "\n"
      end

      new_count = (results[:captain] + results[:exa]).count { |r| !existing_urls.include?(ContentSource.canonicalize_url(r[:url])) }
      output << "**Summary:** #{new_count} new articles to ingest, #{total - new_count} already in DB.\n"
      output
    end
  end
end
