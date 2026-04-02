# Pin npm packages by running ./bin/importmap

pin "application"
pin "admin", preload: false
pin "@hotwired/turbo-rails", to: "turbo.min.js"
pin "@hotwired/stimulus", to: "stimulus.min.js"
pin "@hotwired/stimulus-loading", to: "stimulus-loading.js"
pin_all_from "app/javascript/controllers", under: "controllers", preload: false
pin_all_from "app/javascript/lib", under: "lib", preload: false
pin_all_from "app/javascript/utils", under: "utils", preload: false
pin "local-time", to: "local-time.es2017-esm.js"
pin "trix", preload: false
pin "@rails/actiontext", to: "actiontext.esm.js", preload: false
pin "@rails/actioncable", to: "actioncable.esm.js", preload: false
pin "choices.js", preload: false # @11.1.0
pin "autosize", preload: false # @6.0.1
