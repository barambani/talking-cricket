.PHONY: run dry-run test typecheck check

dry_run ?= false

run:
	node src/main.ts tui $(if $(filter true,$(dry_run)),--dry-run,)

dry-run:
	$(MAKE) run dry_run=true


test:
	node --test tests/*.test.ts

typecheck:
	npm run typecheck

check: typecheck test
