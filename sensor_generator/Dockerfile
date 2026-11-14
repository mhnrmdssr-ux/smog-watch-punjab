FROM python:3.11-slim

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy the package as a proper Python package name
COPY src/ ./sensor_generator

ENV PYTHONUNBUFFERED=1

ENTRYPOINT ["python", "-m", "sensor_generator"]


