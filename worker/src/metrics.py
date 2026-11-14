# Worker package metrics

from prometheus_client import Counter, Histogram

# Counters
BATCHES_PROCESSED = Counter("batches_processed_total", "Total number of batches processed successfully")
BATCH_FAILURES = Counter("batch_failures_total", "Total number of batch processing failures")
ROWS_REJECTED = Counter("rows_rejected_total", "Total number of rows rejected during processing")
SUSPECT_READINGS = Counter("suspect_readings_total", "Total number of suspect readings flagged")
DEAD_LETTERS = Counter("dead_letters_total", "Total number of batches moved to dead-letter queue")

# Histogram for processing time per batch (seconds)
PROCESSING_SECONDS = Histogram("batch_processing_seconds", "Batch processing duration in seconds")
