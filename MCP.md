# Uso del MCP `creality-print`

Servidor MCP para Creality Print y impresoras Creality OS / Moonraker. Versión actual: **1.8.0**.

Permite inspeccionar modelos, laminar, comparar perfiles, optimizar un proyecto completo y controlar la impresora desde Cursor o Claude Desktop. La impresión **no se inicia sola**: `slice_and_print` y `upload_gcode` dejan `start_print` en `false` salvo que se pida lo contrario.

## Requisitos

- Windows con Creality Print instalado.
- Node.js para ejecutar `dist/index.js`.
- Impresora en la red local si se van a usar estado, cámara, subida o control.

Compilar después de cambiar el código:

```powershell
cd C:\Users\crisz\workspace\creality_mcp
npm run build
```

El servidor se lanza con:

```text
node C:\Users\crisz\workspace\creality_mcp\dist\index.js
```

## Conexión

En Cursor, `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "creality-print": {
      "command": "node",
      "args": ["c:\\Users\\crisz\\workspace\\creality_mcp\\dist\\index.js"]
    }
  }
}
```

En Claude Desktop, usa la misma entrada en la configuración de servidores MCP. Después de recompilar, reinicia el cliente para que cargue `dist/index.js`.

Variables opcionales:

| Variable | Uso |
| --- | --- |
| `CREALITY_PRINT_EXE` | Ruta a `CrealityPrint.exe` si no está en la instalación habitual |
| `CREALITY_DATA_DIR` | Carpeta de datos de Creality Print |
| `CREALITY_PRINTER_IP` | IP de la impresora si no debe tomarse de `deviceInfo.json` |
| `CREALITY_MCP_MAX_CONCURRENCY` | Máximo de procesos `CrealityPrint.exe` a la vez (por defecto 4) |
| `MCP_AUTH_TOKEN` | Token si el servidor se expone por HTTP |

## Flujo recomendado

1. `get_creality_environment` confirma impresora, perfiles activos y `baselineProcessProfile`.
2. `inspect_stl` y `analyze_printability` revisan medidas, cama, base y voladizos.
3. `optimize_project_pipeline` genera el proyecto listo para laminar.
4. Revisar el `.3mf` con `open_in_creality_print`.
5. Subir el G-code solo cuando la pieza esté aprobada.

Las rutas pueden ir como `stl_path`, `input_file` o `input_path`. Los trabajos largos usan `async: true` y se consultan con `get_job_status` pasando `job_id` o `id`.

## `print_mode`

`optimize_project_pipeline` acepta `print_mode`:

| Valor | Para qué sirve | Qué genera |
| --- | --- | --- |
| `quality` | Muestras, fotos y piezas donde importa el acabado | Una carpeta con perfil más sólido y más lento |
| `production` | Lotes cuando el tiempo de una sola impresora es el límite | Una carpeta orientada a menor tiempo |
| `both` | Dejar las dos versiones listas | Subcarpetas `calidad/` y `produccion/`, más una comparación |

Si omites `print_mode`, el pipeline conserva el comportamiento anterior: usa `use_case`, `goal` y, si hace falta, `tune_variants`.

Cuando `print_mode` está definido, el pipeline usa recetas fijas y no mezcla `tune_variants`:

**Calidad**

- Ranking `balanced` con `quality_weight` 0.65.
- Variantes: 0.20 mm y 0.16 mm, 3 paredes, 15% Gyroid, sin soportes, y una variante con `tree_slim` solo desde la cama.
- Pared exterior más lenta para cuidar detalles.

**Producción**

- Ranking `time`.
- Variantes: 0.20 mm Fast, 0.24 mm y 0.28 mm Draft.
- 2 paredes, relleno Grid o Lightning, sin soportes y velocidades altas.

En `both`, cada modo guarda su perfil si pasas `save_profile_name`. El nombre recibe el sufijo ` Calidad` o ` Produccion`. Ejemplo: `Torre Dados Portal Arcano @SPARKX i7` queda como:

- `Torre Dados Portal Arcano @SPARKX i7 Calidad`
- `Torre Dados Portal Arcano @SPARKX i7 Produccion`

`include_baseline` viene activo y compara contra el perfil de sistema, por ejemplo `0.20mm Standard @SPARKX i7 0.4 nozzle`.

`brim_margin_mm` vale 5 por defecto y el pipeline puede activar brim. Si la pieza ya tiene base plana, pasa `ensure_brim_mm: 0`.

### Ejemplo: generar ambas versiones

```json
{
  "stl_path": "C:\\Users\\crisz\\workspace\\impresion_3d\\torre_dados\\torre_portal_arcano.stl",
  "output_dir": "C:\\Users\\crisz\\workspace\\impresion_3d\\modelo_calidad_y_produccion",
  "print_mode": "both",
  "machine_profile": "SPARKX i7 0.4 nozzle",
  "filament_profile": "Hyper PLA @SPARKX i7 0.4 nozzle",
  "save_profile_name": "Torre Dados Portal Arcano @SPARKX i7",
  "ensure_brim_mm": 0,
  "verify_3mf": true,
  "async": true
}
```

Luego consulta `get_job_status` hasta `status: "completed"`. El resultado incluye:

- `quality.project3mfPath` y `production.project3mfPath`
- tiempos, gramos y costo de cada versión
- `comparison.timeSavedSeconds` y `comparison.timeSavedPct`

Usa la versión de calidad para una pieza de exhibición y la de producción para fabricar en serie. Antes de adoptar producción, imprime una unidad y revisa detalles finos, como runas de 1.2 mm, y el recorrido interno del dado.

### Ejemplo: solo producción

Cambia `print_mode` a `"production"` y usa una carpeta propia. El resto del llamado puede ser igual.

## Herramientas

### Entorno y perfiles

- `get_creality_environment`: instalación, perfiles activos, perfil base de sistema e impresoras.
- `list_profiles`, `read_profile`, `save_profile`, `diff_profiles`.

### Geometría

- `inspect_stl`, `scale_stl`, `rotate_stl`, `cut_stl`, `mirror_stl`, `merge_stls`.
- `analyze_printability`, `auto_orient_stl`, `suggest_slicer_settings`.
- `auto_split_for_bed`, `arrange_plate`, `render_stl_thumbnail`.

### Laminado y proyectos

- `slice_model`, `compare_slice_configs`, `batch_slice_models`, `slice_multi_models`.
- `optimize_orientation_by_cost`, `optimize_project_pipeline`.
- `create_3mf_project`, `inspect_3mf`, `inspect_gcode`, `estimate_print_cost`.
- `insert_pause_at_layer`, `open_in_creality_print`.

`slice_model` acepta `use_system_default_process: true` para laminar con el perfil estándar aunque Creality Print tenga activo un perfil de usuario.

### Impresora

- `get_printer_status`, `get_printer_snapshot`, `list_printer_files`, `get_print_history`.
- `upload_gcode`, `batch_upload_gcodes`, `control_print`, `set_temperatures`, `send_gcode`.
- `emergency_stop`.

### Trabajos en segundo plano

- `get_job_status`, `list_jobs`, `cancel_job`, `cleanup_temp_artifacts`.

## Prompt de ejemplo

```text
Usa el MCP creality-print.

1. Llama a get_creality_environment, inspect_stl y analyze_printability.
2. Ejecuta optimize_project_pipeline con print_mode "both", async true,
   ensure_brim_mm 0 y save_profile_name.
3. Monitorea get_job_status hasta completed.
4. Muéstrame tiempo, gramos y costo de calidad, producción y baseline.
5. No inicies la impresión. Pregúntame si abro el 3MF de calidad o el de producción.
```

## Notas

- El costo que calcula el MCP cubre filamento y electricidad con los precios que le pases. No incluye mano de obra, fallos, empaque ni margen.
- `goal: "time"` y `goal: "cost"` ordenan solo por tiempo o por costo. En esos modos, `quality_weight` no cambia el ganador. Para cuidar calidad, usa `print_mode: "quality"` o `goal: "balanced"`.
- Una pieza funcional con canal interno debe evitar soportes dentro del recorrido. Las recetas de calidad y producción dejan una variante sin soportes y, en calidad, otra con soportes solo desde la cama.
