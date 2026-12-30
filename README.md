# mcp_creality

Servidor [MCP](https://modelcontextprotocol.io) para **Creality Print** en Windows e impresoras Creality OS / Moonraker. Permite que asistentes como Cursor o Claude Desktop analicen modelos 3D, los laminen, comparen costos y tiempos, y controlen la impresora.

> Proyecto independiente, sin afiliación con Creality.

## Qué puede hacer

- **Analizar y preparar STL:** medidas, imprimibilidad, orientación, escala, cortes y distribución en la cama.
- **Laminar:** uno o varios modelos, con comparación de configuraciones y costo estimado.
- **Optimizar un proyecto completo:** versión de calidad, de producción o ambas, con `print_mode`.
- **Crear proyectos 3MF** listos para abrir en Creality Print.
- **Controlar la impresora:** estado, cámara, archivos, temperaturas y subida de G-code.

Son 44 herramientas en total. La [guía de uso](MCP.md) las describe todas e incluye ejemplos.

## Requisitos

- Windows con [Creality Print](https://www.creality.com/pages/download-software) instalado.
- Node.js 22.12 o posterior.
- Impresora en la red local, solo para las funciones de impresora.

Probado con una SPARKX i7 (boquilla de 0.4 mm) y Creality Print 7.2 y 8.0.

## Instalación

```powershell
git clone https://github.com/criszmendoza/mcp_creality.git
cd mcp_creality
npm install
npm run build
```

## Configuración

Agrega el servidor a `.cursor/mcp.json` en Cursor, o a `claude_desktop_config.json` en Claude Desktop. Cambia la ruta por la de tu copia:

```json
{
  "mcpServers": {
    "creality-print": {
      "command": "node",
      "args": ["C:\\ruta\\a\\mcp_creality\\dist\\index.js"]
    }
  }
}
```

Reinicia la aplicación y pide: *"Usa creality-print y muéstrame el entorno"*. Debe responder con la instalación, los perfiles y las impresoras detectadas.

### Variables de entorno opcionales

| Variable | Uso |
| --- | --- |
| `CREALITY_PRINT_EXE` | Ruta a `CrealityPrint.exe` |
| `CREALITY_DATA_DIR` | Carpeta de datos de Creality Print |
| `CREALITY_PRINTER_IP` | IP de la impresora |
| `CREALITY_MCP_MAX_CONCURRENCY` | Laminados simultáneos (4 por defecto) |

### Elegir la versión de Creality Print

Si hay varias versiones instaladas, se usa la más alta. Para fijar la 7.2, define las dos variables juntas dentro de la entrada `creality-print`:

```json
"env": {
  "CREALITY_PRINT_EXE": "C:\\Program Files\\Creality\\Creality Print 7.2\\CrealityPrint.exe",
  "CREALITY_DATA_DIR": "C:\\Users\\TU_USUARIO\\AppData\\Roaming\\Creality\\Creality Print\\7.3"
}
```

La carpeta `7.3` es correcta: es la que usa Creality Print 7.2.

## Ejemplo

```text
Usa creality-print para optimizar C:\modelos\pieza.stl con print_mode "both".
Compara tiempo, gramos y costo de ambas versiones. No inicies la impresión.
```

## Limitaciones y seguridad

- **Proyectos 3MF de 7.x en Creality Print 8.0:** por ahora el servidor no puede laminarlos. Usa la 7.2 para esos archivos.
- **Inicio de impresión:** `slice_and_print` y `upload_gcode` no inician la impresión salvo que se pida con `start_print`.
- **Acciones inmediatas:** `control_print`, `set_temperatures`, `send_gcode` y `emergency_stop` actúan directamente sobre la impresora. Revisa cada llamada antes de aprobarla.
