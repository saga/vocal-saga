CREATE TABLE project_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE source_revisions (revision_id TEXT PRIMARY KEY, file_name TEXT NOT NULL, format TEXT NOT NULL, source_fingerprint TEXT NOT NULL, parser_version TEXT NOT NULL, segment_count INTEGER NOT NULL, created_at TEXT NOT NULL, source_file_path TEXT, source_file_hash TEXT, source_file_size INTEGER);
CREATE TABLE source_segments (source_revision_id TEXT NOT NULL, segment_id TEXT NOT NULL, ordinal INTEGER NOT NULL, text TEXT NOT NULL, kind TEXT NOT NULL, context_path TEXT NOT NULL, page INTEGER, level INTEGER, marker TEXT, path TEXT, start_time TEXT, end_time TEXT, source_hash TEXT NOT NULL, PRIMARY KEY(source_revision_id, segment_id));
CREATE TABLE prompt_revisions (prompt_revision_id TEXT PRIMARY KEY, name TEXT NOT NULL, system_prompt TEXT NOT NULL, user_prompt_template TEXT NOT NULL, config_json TEXT NOT NULL, fingerprint TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE literary_memory_revisions (memory_revision_id TEXT PRIMARY KEY, version INTEGER NOT NULL, memory_json TEXT NOT NULL, fingerprint TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE translation_runs (run_id TEXT PRIMARY KEY, source_revision_id TEXT NOT NULL, prompt_revision_id TEXT NOT NULL, literary_memory_revision_id TEXT, status TEXT NOT NULL, scope_json TEXT NOT NULL, run_fingerprint TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, source_lang TEXT NOT NULL, target_lang TEXT NOT NULL, translation_mode TEXT NOT NULL, review_enabled INTEGER NOT NULL, parent_run_id TEXT, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, error TEXT);
CREATE TABLE run_segments (run_id TEXT NOT NULL, segment_id TEXT NOT NULL, source_hash TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, candidate_result_id TEXT, error TEXT, updated_at TEXT NOT NULL, PRIMARY KEY(run_id, segment_id));
CREATE TABLE translation_results (result_id TEXT PRIMARY KEY, run_id TEXT, source_revision_id TEXT NOT NULL, prompt_revision_id TEXT, segment_id TEXT NOT NULL, source_hash TEXT NOT NULL, run_fingerprint TEXT NOT NULL, translation_text TEXT NOT NULL, origin TEXT NOT NULL, accepted INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, accepted_at TEXT);
CREATE TABLE review_findings (finding_id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, segment_id TEXT NOT NULL, category TEXT NOT NULL, priority TEXT NOT NULL, finding_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL);
CREATE TABLE sqlite_sequence(name,seq);
CREATE TABLE translation_briefs (run_id TEXT NOT NULL, batch_index INTEGER NOT NULL, source_revision_id TEXT NOT NULL, prompt_revision_id TEXT NOT NULL, memory_revision_id TEXT, brief_hash TEXT NOT NULL, brief_chars INTEGER NOT NULL, source_segment_ids_json TEXT NOT NULL, brief_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(run_id, batch_index));
CREATE TABLE translation_context_deltas (run_id TEXT NOT NULL, first_segment_id TEXT NOT NULL, batch_index INTEGER NOT NULL, first_ordinal INTEGER NOT NULL, source_segment_ids_json TEXT NOT NULL, delta_json TEXT NOT NULL, validation_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(run_id, first_segment_id));
CREATE TABLE run_name_decisions (run_id TEXT NOT NULL, normalized_source TEXT NOT NULL, source TEXT NOT NULL, aliases_json TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL, source_status TEXT NOT NULL, decision_source TEXT NOT NULL, decided_ordinal INTEGER NOT NULL, evidence_segment_ids_json TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(run_id, normalized_source));
CREATE TABLE run_name_decision_snapshots (run_id TEXT PRIMARY KEY, source_revision_id TEXT NOT NULL, decision_count INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE run_name_provisional_decisions (run_id TEXT NOT NULL, normalized_source TEXT NOT NULL, source TEXT NOT NULL, aliases_json TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL, source_status TEXT NOT NULL, decision_source TEXT NOT NULL, decided_ordinal INTEGER NOT NULL, evidence_segment_ids_json TEXT NOT NULL, leader_batch_index INTEGER NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(run_id, normalized_source));
CREATE TABLE quality_audits (audit_id TEXT PRIMARY KEY, source_revision_id TEXT NOT NULL, run_id TEXT, report_json TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE quality_evaluations (evaluation_id TEXT PRIMARY KEY, source_revision_id TEXT NOT NULL, before_run_id TEXT NOT NULL, after_run_id TEXT NOT NULL, report_json TEXT NOT NULL, blind_mapping_json TEXT NOT NULL, blind_reviews_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE project_events (event_id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, event_type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE document_translation_comparisons (
      comparison_id TEXT PRIMARY KEY,
      source_revision_id TEXT NOT NULL,
      prompt_revision_id TEXT,
      memory_revision_id TEXT,
      source_lang TEXT NOT NULL,
      target_lang TEXT NOT NULL,
      translation_mode TEXT NOT NULL,
      segment_ids_json TEXT NOT NULL,
      source_json TEXT NOT NULL,
      context_hash TEXT,
      context_chars INTEGER NOT NULL DEFAULT 0,
      model_a_json TEXT NOT NULL,
      model_b_json TEXT NOT NULL,
      model_c_json TEXT,
      comparison_started_at TEXT,
      comparison_finished_at TEXT,
      comparison_duration_ms INTEGER,
      concurrency INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
CREATE TABLE context_graph_meta (source_revision_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(source_revision_id, key));
CREATE TABLE context_graph_nodes (node_id TEXT PRIMARY KEY, source_revision_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, normalized_name TEXT NOT NULL, attributes_json TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE context_graph_edges (edge_id TEXT PRIMARY KEY, source_revision_id TEXT NOT NULL, source_node_id TEXT NOT NULL, target_node_id TEXT NOT NULL, kind TEXT NOT NULL, attributes_json TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE context_graph_evidence (evidence_id INTEGER PRIMARY KEY AUTOINCREMENT, source_revision_id TEXT NOT NULL, node_id TEXT, edge_id TEXT, segment_id TEXT NOT NULL, quote TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE context_graph_chapters (source_revision_id TEXT NOT NULL, chapter_key TEXT NOT NULL, chapter_order INTEGER NOT NULL, chapter_title TEXT NOT NULL, summary TEXT NOT NULL, summary_kind TEXT NOT NULL, segment_ids_json TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(source_revision_id, chapter_key));
CREATE TABLE context_graph_runs (run_id TEXT PRIMARY KEY, source_revision_id TEXT NOT NULL, status TEXT NOT NULL, phase TEXT NOT NULL, progress_json TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, error TEXT);
CREATE TABLE context_graph_source_features (source_revision_id TEXT NOT NULL, segment_id TEXT NOT NULL, ordinal INTEGER NOT NULL, chapter_key TEXT NOT NULL, features_json TEXT NOT NULL, index_version TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(source_revision_id, segment_id));
CREATE INDEX idx_source_segments_order ON source_segments(source_revision_id, ordinal);
CREATE INDEX idx_prompt_revisions_created ON prompt_revisions(created_at DESC);
CREATE INDEX idx_literary_memory_created ON literary_memory_revisions(created_at DESC);
CREATE INDEX idx_translation_runs_created ON translation_runs(created_at DESC);
CREATE INDEX idx_run_segments_status ON run_segments(run_id, status);
CREATE INDEX idx_translation_results_segment ON translation_results(segment_id, accepted, created_at DESC);
CREATE INDEX idx_translation_results_run ON translation_results(run_id, created_at DESC);
CREATE INDEX idx_review_findings_run ON review_findings(run_id, segment_id);
CREATE INDEX idx_translation_briefs_run ON translation_briefs(run_id, batch_index);
CREATE INDEX idx_translation_context_deltas_order ON translation_context_deltas(run_id, first_ordinal);
CREATE INDEX idx_run_name_decisions_order ON run_name_decisions(run_id, decided_ordinal);
CREATE INDEX idx_run_name_provisional_order ON run_name_provisional_decisions(run_id, decided_ordinal);
CREATE INDEX idx_quality_audits_created ON quality_audits(created_at DESC);
CREATE INDEX idx_quality_evaluations_created ON quality_evaluations(created_at DESC);
CREATE INDEX idx_project_events_run ON project_events(run_id, event_id);
CREATE INDEX idx_document_comparisons_created
      ON document_translation_comparisons(created_at DESC);
CREATE INDEX idx_context_nodes_revision ON context_graph_nodes(source_revision_id, kind, status);
CREATE INDEX idx_context_edges_revision ON context_graph_edges(source_revision_id, status);
CREATE INDEX idx_context_evidence_node ON context_graph_evidence(source_revision_id, node_id);
CREATE INDEX idx_context_evidence_edge ON context_graph_evidence(source_revision_id, edge_id);
CREATE INDEX idx_context_chapters_order ON context_graph_chapters(source_revision_id, chapter_order);
CREATE INDEX idx_context_runs_started ON context_graph_runs(started_at DESC);
CREATE INDEX idx_source_features_ordinal ON context_graph_source_features(source_revision_id, ordinal);
CREATE INDEX idx_source_features_chapter ON context_graph_source_features(source_revision_id, chapter_key, ordinal);
