.PHONY: test typecheck check

test:
	node --test tests/*.test.ts

typecheck:
	npm run typecheck

check: typecheck test
