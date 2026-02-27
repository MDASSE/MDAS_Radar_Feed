import { useEffect, useRef, useState } from 'react';
import { 
  polarToCartesian,
  detectTargets,
  type RadarPacket,
  type RadarLine
} from '../utils/simradParser';

interface RadarTarget {
  bytes: number;
  angle: number;
  angle_index: number;
  range: number;
  intensity: number;
  id?: number;
}

interface RadarProps {
  onTargetSelect?: (target: RadarTarget) => void;
  onTargetsUpdate?: (targets: RadarTarget[]) => void;
  radarPacket?: RadarPacket;  // Pre-parsed radar packet from server
  targets?: RadarTarget[];  // Pre-generated targets (takes precedence over radarPacket)
  intensityThreshold?: number;  // Threshold for target detection (0-255)
  maxRange?: number;  // Maximum radar range in meters
  showSweepLines?: boolean;  // Whether to draw radar sweep lines
  sweepPersistence?: number;  // Number of sweeps to keep visible
}

export default function Radar({ 
  onTargetSelect, 
  onTargetsUpdate,
  radarPacket,
  targets: targetsProp,
  intensityThreshold = 100,
  maxRange: maxRangeProp,
  showSweepLines = true,
  sweepPersistence = 5
}: RadarProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const animationFrameRef = useRef<number | null>(null);
  const radarLinesRef = useRef<RadarLine[]>([]);
  const targetsRef = useRef<RadarTarget[]>([]);
  const sweepHistoryRef = useRef<RadarLine[]>([]); // Store sweep history for persistence
  const mapDrawnRef = useRef<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  
  // Use maxRange from packet if available, otherwise use prop or default
  const maxRange = radarPacket?.maxRangeMeters ?? maxRangeProp ?? 10000;

  // Map settings (user-configurable)
  const [mapCenterLat, setMapCenterLat] = useState<number>(37.7749);   // San Francisco area - good maritime demo location
  const [mapCenterLng, setMapCenterLng] = useState<number>(-122.4194);
  const mapZoom = 11; // Fixed zoom level
  const [latInput, setLatInput] = useState<string>('37.7749');
  const [lngInput, setLngInput] = useState<string>('-122.4194');

  // Cache for loaded map tiles so we don't re-download them
  const mapTilesCache = useRef<Map<string, HTMLImageElement>>(new Map());

  // Handle coordinate input submission
  const handleCoordinateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const lat = parseFloat(latInput);
    const lng = parseFloat(lngInput);
    
    if (!isNaN(lat) && !isNaN(lng) && 
        lat >= -90 && lat <= 90 && 
        lng >= -180 && lng <= 180) {
      setMapCenterLat(lat);
      setMapCenterLng(lng);
      // Clear map cache when coordinates change significantly
      mapTilesCache.current.clear();
      mapDrawnRef.current = false;
    } else {
      setError('Invalid coordinates. Lat: -90 to 90, Lng: -180 to 180');
      setTimeout(() => setError(null), 3000);
    }
  };

  // Convert lat/lng to pixel coordinates (Web Mercator projection)
  const latLngToPixel = (lat: number, lng: number, zoom: number, tileSize: number = 256) => {
    const n = Math.pow(2, zoom);
    const latRad = (lat * Math.PI) / 180;
    const x = ((lng + 180) / 360) * n * tileSize;
    const y = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n * tileSize;
    return { x, y };
  };

  // Load a map tile from OpenStreetMap
  const loadMapTile = async (x: number, y: number, z: number): Promise<HTMLImageElement | null> => {
    const tileKey = `${z}/${x}/${y}`;

    // Check cache
    if (mapTilesCache.current.has(tileKey)) {
      return mapTilesCache.current.get(tileKey)!;
    }

    return new Promise((resolve) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        mapTilesCache.current.set(tileKey, img);
        // Simple cache size limit
        if (mapTilesCache.current.size > 100) {
          const firstKey = mapTilesCache.current.keys().next().value;
          if (firstKey) {
            mapTilesCache.current.delete(firstKey);
          }
        }
        resolve(img);
      };
      img.onerror = () => {
        resolve(null);
      };
      img.src = `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
    });
  };

  // Draw map background into the map canvas
  const drawMap = async (
    ctx: CanvasRenderingContext2D, 
    centerLat: number, 
    centerLng: number, 
    zoom: number, 
    canvasWidth: number, 
    canvasHeight: number
  ) => {
    const tileSize = 256;
    const centerPixel = latLngToPixel(centerLat, centerLng, zoom, tileSize);

    // Pixel coordinates of the top-left and bottom-right of the canvas
    const topLeftPixel = {
      x: centerPixel.x - canvasWidth / 2,
      y: centerPixel.y - canvasHeight / 2
    };
    const bottomRightPixel = {
      x: centerPixel.x + canvasWidth / 2,
      y: centerPixel.y + canvasHeight / 2
    };

    const topLeftTile = {
      x: Math.floor(topLeftPixel.x / tileSize),
      y: Math.floor(topLeftPixel.y / tileSize)
    };
    const bottomRightTile = {
      x: Math.floor(bottomRightPixel.x / tileSize),
      y: Math.floor(bottomRightPixel.y / tileSize)
    };

    for (let x = topLeftTile.x; x <= bottomRightTile.x; x++) {
      for (let y = topLeftTile.y; y <= bottomRightTile.y; y++) {
        const tile = await loadMapTile(x, y, zoom);
        if (tile) {
          const drawX = x * tileSize - topLeftPixel.x;
          const drawY = y * tileSize - topLeftPixel.y;
          ctx.drawImage(tile, drawX, drawY);
        }
      }
    }

    // Overlay center coordinates for context
    ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
    ctx.font = '11px monospace';
    ctx.textAlign = 'left';
    ctx.fillText(
      `Center: ${centerLat.toFixed(4)}°, ${centerLng.toFixed(4)}°`, 
      10, 
      20
    );
  };

  // Process targets prop or radar packet data when it changes
  useEffect(() => {
    try {
      // If targets are provided directly, use them
      if (targetsProp) {
        targetsRef.current = targetsProp;
        if (onTargetsUpdate) {
          onTargetsUpdate(targetsProp);
        }
      } else if (radarPacket) {
        // Update radar lines
        radarLinesRef.current = radarPacket.lines;

        // Add to sweep history
        sweepHistoryRef.current.push(...radarPacket.lines);
        
        // Keep only last N sweeps
        const maxSweeps = sweepPersistence * 360; // Assuming 360 lines per full sweep
        if (sweepHistoryRef.current.length > maxSweeps) {
          sweepHistoryRef.current = sweepHistoryRef.current.slice(-maxSweeps);
        }

        // Detect targets from all lines
        const allTargets: RadarTarget[] = [];
        let targetId = 0;
        
        radarPacket.lines.forEach(line => {
          const lineTargets = detectTargets(line, intensityThreshold);
          lineTargets.forEach(target => {
            // Calculate bytes from intensity (assuming 1 byte per intensity value)
            const bytes = target.intensity;
            allTargets.push({
              bytes,
              angle: target.angle,
              angle_index: line.angleIndex,
              range: target.range,
              intensity: target.intensity,
              id: targetId++,
            });
          });
        });
        
        targetsRef.current = allTargets;
        if (onTargetsUpdate) {
          onTargetsUpdate(allTargets);
        }
      }
    } catch (err: any) {
      console.error('Error processing radar data:', err);
      setError(`Failed to process radar data: ${err.message}`);
    }
  }, [radarPacket, targetsProp, intensityThreshold, sweepPersistence, onTargetsUpdate]);

  // Animation and rendering
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    // Pre-load map tiles in background and draw immediately
    const preloadMap = async () => {
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      
      // Draw fallback background first
      ctx.fillStyle = '#1e3a5f';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      
      try {
        await drawMap(
          ctx, 
          mapCenterLat, 
          mapCenterLng, 
          mapZoom, 
          canvas.width, 
          canvas.height
        );
        mapDrawnRef.current = true;
        console.log('Map loaded successfully');
      } catch (error) {
        console.error('Error loading map:', error);
        // Keep fallback background
      }
    };

    void preloadMap();

    const drawGrid = (ctx: CanvasRenderingContext2D, centerX: number, centerY: number, size: number) => {
      ctx.strokeStyle = 'rgba(0, 255, 255, 0.3)';
      ctx.lineWidth = 1;

      // Draw range rings
      for (let i = 1; i <= 5; i++) {
        ctx.beginPath();
        ctx.arc(centerX, centerY, (size / 5) * i, 0, Math.PI * 2);
        ctx.stroke();
      }

      // Draw crosshairs
      ctx.beginPath();
      ctx.moveTo(centerX - size / 2, centerY);
      ctx.lineTo(centerX + size / 2, centerY);
      ctx.moveTo(centerX, centerY - size / 2);
      ctx.lineTo(centerX, centerY + size / 2);
      ctx.stroke();

      // Draw cardinal directions
      ctx.fillStyle = 'rgba(0, 255, 255, 0.8)';
      ctx.font = 'bold 14px Arial';
      ctx.textAlign = 'center';
      ctx.fillText('N', centerX, centerY - size / 2 - 5);
      ctx.fillText('E', centerX + size / 2 + 5, centerY);
      ctx.fillText('S', centerX, centerY + size / 2 + 20);
      ctx.fillText('W', centerX - size / 2 - 5, centerY);
    };

    const drawRadarSweep = (ctx: CanvasRenderingContext2D, centerX: number, centerY: number, scale: number, line: RadarLine) => {
      // Draw intensity data as a line
      ctx.strokeStyle = 'rgba(0, 255, 0, 0.3)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      
      for (let i = 0; i < line.intensities.length; i++) {
        const intensity = line.intensities[i];
        if (intensity > 0) {
          const range = (i / line.intensities.length) * line.range;
          const { x, y } = polarToCartesian(line.angle, range);
          
          const screenX = centerX + x / scale;
          const screenY = centerY - y / scale;
          
          // Color based on intensity
          const alpha = Math.min(intensity / 255, 0.8);
          ctx.strokeStyle = `rgba(0, 255, 0, ${alpha * 0.3})`;
          
          if (i === 0) {
            ctx.moveTo(screenX, screenY);
          } else {
            ctx.lineTo(screenX, screenY);
          }
        }
      }
      ctx.stroke();
    };

    const drawTargets = (ctx: CanvasRenderingContext2D, centerX: number, centerY: number, scale: number) => {
      const targets = targetsRef.current;
      
      targets.forEach((target) => {
        // Calculate x, y from polar coordinates (angle, range)
        const { x, y } = polarToCartesian(target.angle, target.range);
        const screenX = centerX + x / scale;
        const screenY = centerY - y / scale;

        // Skip if outside visible range
        if (Math.abs(x) > maxRange || Math.abs(y) > maxRange) {
          return;
        }

        // Draw target dot (size based on intensity)
        const size = Math.max(3, Math.min(8, target.intensity / 30));
        ctx.fillStyle = `rgba(0, 255, 0, ${Math.min(1, target.intensity / 255)})`;
        ctx.beginPath();
        ctx.arc(screenX, screenY, size, 0, Math.PI * 2);
        ctx.fill();

        // Draw target ring
        ctx.strokeStyle = `rgba(0, 255, 0, ${Math.min(0.8, target.intensity / 255)})`;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(screenX, screenY, size + 2, 0, Math.PI * 2);
        ctx.stroke();

        // Draw range label for strong targets
        if (target.intensity > 150) {
          const distanceNm = target.range / 1852; // Convert to nautical miles
          ctx.fillStyle = 'rgba(0, 255, 0, 0.9)';
          ctx.font = '10px monospace';
          ctx.textAlign = 'left';
          ctx.fillText(`${distanceNm.toFixed(1)}nm`, screenX + size + 5, screenY);
        }
      });
    };

    const handleClick = (e: MouseEvent) => {
      const rect = canvas.getBoundingClientRect();
      const clickX = e.clientX - rect.left;
      const clickY = e.clientY - rect.top;
      
      const centerX = canvas.width / 2;
      const centerY = canvas.height / 2;
      const radarSize = Math.min(canvas.width, canvas.height) * 0.85;
      const scale = maxRange / (radarSize / 2);

      // Find clicked target
      const clickedTarget = targetsRef.current.find(t => {
        const { x, y } = polarToCartesian(t.angle, t.range);
        const screenX = centerX + x / scale;
        const screenY = centerY - y / scale;
        const distance = Math.sqrt((clickX - screenX) ** 2 + (clickY - screenY) ** 2);
        return distance < 15;
      });

      if (clickedTarget && onTargetSelect) {
        onTargetSelect(clickedTarget);
      }
    };

    const animate = () => {
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      // Always redraw map background each frame (tiles are cached, so it's fast)
      // Clear canvas first
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      
      // Draw map from cache if available
      const tileSize = 256;
      const centerPixel = latLngToPixel(mapCenterLat, mapCenterLng, mapZoom, tileSize);
      const topLeftPixel = {
        x: centerPixel.x - canvas.width / 2,
        y: centerPixel.y - canvas.height / 2
      };
      const topLeftTile = {
        x: Math.floor(topLeftPixel.x / tileSize),
        y: Math.floor(topLeftPixel.y / tileSize)
      };
        const bottomRightTile = {
          x: Math.floor((centerPixel.x + canvas.width / 2) / tileSize),
          y: Math.floor((centerPixel.y + canvas.height / 2) / tileSize)
        };

        // Draw fallback background
        ctx.fillStyle = '#1e3a5f';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        // Draw map tiles from cache
        let tilesDrawn = 0;
        for (let x = topLeftTile.x; x <= bottomRightTile.x; x++) {
          for (let y = topLeftTile.y; y <= bottomRightTile.y; y++) {
            const tileKey = `${mapZoom}/${x}/${y}`;
            const tile = mapTilesCache.current.get(tileKey);
            if (tile) {
              const drawX = x * tileSize - topLeftPixel.x;
              const drawY = y * tileSize - topLeftPixel.y;
              ctx.drawImage(tile, drawX, drawY);
              tilesDrawn++;
            } else {
              // Load tile asynchronously if not in cache
              loadMapTile(x, y, mapZoom).then(tile => {
                if (tile) {
                  mapTilesCache.current.set(tileKey, tile);
                }
              });
            }
          }
        }

      // Update map drawn flag if we have tiles
      if (tilesDrawn > 0) {
        mapDrawnRef.current = true;
      }

      // Draw coordinate label with high contrast
      ctx.font = 'bold 13px monospace';
      ctx.textAlign = 'left';
      const coordText = `Center: ${mapCenterLat.toFixed(4)}°, ${mapCenterLng.toFixed(4)}° | Zoom: ${mapZoom}`;
      
      // Draw strong black outline for maximum readability
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.9)';
      ctx.lineWidth = 4;
      ctx.lineJoin = 'round';
      ctx.miterLimit = 2;
      ctx.strokeText(coordText, 10, 20);
      
      // Draw bright cyan fill to match radar theme
      ctx.fillStyle = '#00FFFF'; // Bright cyan
      ctx.fillText(coordText, 10, 20);

      // Draw a very subtle semi-transparent overlay to make radar more visible (but keep map visible)
      ctx.fillStyle = 'rgba(0, 17, 34, 0.2)';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      // Draw grid
      const centerX = canvas.width / 2;
      const centerY = canvas.height / 2;
      const radarSize = Math.min(canvas.width, canvas.height) * 0.85;
      const scale = maxRange / (radarSize / 2);

      drawGrid(ctx, centerX, centerY, radarSize);

      // Draw range labels
      ctx.fillStyle = 'rgba(0, 255, 255, 0.5)';
      ctx.font = '10px monospace';
      ctx.textAlign = 'center';
      for (let i = 1; i <= 5; i++) {
        const rangeNm = (i * maxRange / 5) / 1852;
        ctx.fillText(`${rangeNm.toFixed(1)}nm`, centerX + (radarSize / 5) * i + 20, centerY + 5);
      }

      // Draw radar sweep lines (from history for persistence)
      if (showSweepLines) {
        const linesToDraw = sweepHistoryRef.current.length > 0 
          ? sweepHistoryRef.current 
          : radarLinesRef.current;
        
        linesToDraw.forEach(line => {
          drawRadarSweep(ctx, centerX, centerY, scale, line);
        });
      }

      // Draw targets
      drawTargets(ctx, centerX, centerY, scale);

      // Draw own ship at center
      ctx.fillStyle = '#FF0000';
      ctx.beginPath();
      ctx.arc(centerX, centerY, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#FF0000';
      ctx.lineWidth = 2;
      ctx.stroke();

      animationFrameRef.current = requestAnimationFrame(animate);
    };

    canvas.addEventListener('click', handleClick);
    animate();

    return () => {
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current);
      }
      canvas.removeEventListener('click', handleClick);
    };
  }, [maxRange, showSweepLines, onTargetSelect, mapCenterLat, mapCenterLng, mapZoom]);

  return (
    <div className="relative bg-slate-900 rounded-lg shadow-lg p-8">
      {error && (
        <div className="absolute inset-0 flex items-center justify-center bg-slate-900 bg-opacity-90 z-10">
          <div className="text-center p-4">
            <div className="text-red-400 text-lg mb-2">Radar Error</div>
            <div className="text-slate-300 text-sm">{error}</div>
          </div>
        </div>
      )}

      {/* Coordinate Input Controls */}
      <div className="absolute top-4 left-4 z-20 bg-slate-800 bg-opacity-90 rounded-lg p-4 shadow-lg border border-cyan-500">
        <form onSubmit={handleCoordinateSubmit}>
          <div className="text-cyan-400 text-sm font-semibold mb-2">Map Center</div>
          <div className="flex gap-2 items-end">
            <div className="flex-1">
              <label className="block text-xs text-white font-semibold mb-1">Latitude: </label>
              <input
                type="number"
                step="any"
                value={latInput}
                onChange={(e) => setLatInput(e.target.value)}
                className="w-full px-2 py-1 bg-slate-700 text-white rounded text-sm border border-slate-600 focus:border-cyan-500 focus:outline-none"
                placeholder="37.7749"
              />
            </div>
            <div className="flex-1">
              <label className="block text-xs text-white font-semibold mb-1">Longitude: </label>
              <input
                type="number"
                step="any"
                value={lngInput}
                onChange={(e) => setLngInput(e.target.value)}
                className="w-full px-2 py-1 bg-slate-700 text-white rounded text-sm border border-slate-600 focus:border-cyan-500 focus:outline-none"
                placeholder="-122.4194"
              />
            </div>
            <div className="flex items-end">
              <button
                type="submit"
                className="px-4 py-1 bg-blue-700 hover:bg-blue-600 text-white rounded text-sm font-semibold transition-colors shadow-md mb-0.5"
                style={{ backgroundColor: '#1d4ed8', height: '33px' }}
              >
                Update
              </button>
            </div>
          </div>
        </form>
      </div>

      {/* Single canvas with map background and radar overlay */}
      <canvas
        ref={canvasRef}
        width={800}
        height={800}
        className="border-2 border-cyan-500 rounded cursor-crosshair"
      />
    </div>
  );
}
