-- scripts/check_counts.sql
SELECT 'batches' AS table_name, COUNT(*) AS total_rows FROM batches;
SELECT 'weather_readings' AS table_name, COUNT(*) AS total_rows FROM weather_readings;
SELECT 'air_readings' AS table_name, COUNT(*) AS total_rows FROM air_readings;
SELECT 'trust_scores' AS table_name, COUNT(*) AS total_rows FROM trust_scores;
SELECT 'rejected_rows' AS table_name, COUNT(*) AS total_rows FROM rejected_rows;

-- Batch status breakdown
SELECT status, COUNT(*) FROM batches GROUP BY status ORDER BY status;
