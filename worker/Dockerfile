FROM python:3.11-slim

# Install system dependencies (if any) and set workdir
WORKDIR /app

# Install Python dependencies
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy worker source code
COPY src/ ./src/

# Expose metrics port (internal)
EXPOSE 8001

# Run the worker
CMD ["python", "-m", "src.main"]
