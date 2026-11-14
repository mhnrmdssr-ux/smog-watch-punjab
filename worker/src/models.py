from pydantic import BaseModel, Field
from datetime import datetime
from typing import Optional


class WeatherReading(BaseModel):
    city: str
    observed_at: datetime
    temp_c: Optional[float] = None
    humidity: Optional[float] = None
    wind_ms: Optional[float] = None
    rain_mm: Optional[float] = None
    source: str = Field(default='open_meteo', const=True)

class AirReading(BaseModel):
    city: str
    observed_at: datetime
    pm25: Optional[float] = None
    pm10: Optional[float] = None
    us_aqi: Optional[int] = None
    aqi_category: Optional[str] = None
    smog_trap_index: Optional[float] = None
    source: str = Field(default='open_meteo', const=True)

class SensorRow(BaseModel):
    city: str
    observed_at: datetime
    temperature: Optional[float] = None
    humidity: Optional[float] = None
    wind: Optional[float] = None
    rain: Optional[float] = None
    pm25: Optional[float] = None
    pm10: Optional[float] = None
    aqi: Optional[int] = None
    # raw row retained for rejected rows
    raw: dict

class BatchMessage(BaseModel):
    batch_id: str
    source: str  # 'weather', 'air', 'sensor'
    file_path: str
    attempts: int = 0