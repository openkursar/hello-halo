export const createTelemetryTables = `
  CREATE TABLE usage_delivery (
    fact_seq INTEGER NOT NULL REFERENCES fact(seq) ON DELETE CASCADE,
    profile INTEGER NOT NULL, target TEXT NOT NULL, generation TEXT NOT NULL, policy TEXT NOT NULL,
    occurred_at INTEGER NOT NULL, ready_at INTEGER NOT NULL, pending INTEGER NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1, ticket INTEGER, exposed INTEGER NOT NULL DEFAULT 0,
    sdk_seq INTEGER, final_dispatch INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (fact_seq, profile)
  ) WITHOUT ROWID;
  CREATE INDEX delivery_ready ON usage_delivery(ready_at, fact_seq, profile) WHERE pending=1 AND ticket IS NULL;
  CREATE UNIQUE INDEX delivery_order ON usage_delivery(ticket) WHERE pending=1 AND ticket IS NOT NULL;
  CREATE INDEX delivery_age ON usage_delivery(occurred_at) WHERE pending=1;
  CREATE TABLE usage_delivery_state (
    id INTEGER PRIMARY KEY CHECK(id=1), cursor INTEGER NOT NULL DEFAULT 0, issued INTEGER NOT NULL DEFAULT 0,
    pending INTEGER NOT NULL DEFAULT 0, produced INTEGER NOT NULL DEFAULT 0, accepted INTEGER NOT NULL DEFAULT 0,
    expired INTEGER NOT NULL DEFAULT 0, restricted INTEGER NOT NULL DEFAULT 0, invalid INTEGER NOT NULL DEFAULT 0,
    capacity INTEGER NOT NULL DEFAULT 0, late INTEGER NOT NULL DEFAULT 0
  );
  INSERT INTO usage_delivery_state(id) VALUES(1);
  CREATE TRIGGER delivery_added AFTER INSERT ON usage_delivery WHEN NEW.pending=1 BEGIN
    UPDATE usage_delivery_state SET pending=pending+1, produced=produced+1;
  END;
  CREATE TRIGGER delivery_changed AFTER UPDATE OF pending ON usage_delivery WHEN OLD.pending<>NEW.pending BEGIN
    UPDATE usage_delivery_state SET pending=pending+NEW.pending-OLD.pending, produced=produced+NEW.pending;
  END;
  CREATE TRIGGER delivery_expired AFTER DELETE ON usage_delivery WHEN OLD.pending=1 BEGIN
    UPDATE usage_delivery_state SET pending=pending-1, expired=expired+1;
  END;
`
