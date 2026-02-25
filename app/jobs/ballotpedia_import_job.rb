class BallotpediaImportJob < ApplicationJob
  queue_as :low

  def perform(import_id)
    import = BallotpediaImport.find(import_id)
    BallotpediaScraperService.new(verbose: true).process_import!(import)
  end
end
