"""POST /system/import-data - fill a new server (no accounts yet) with a desktop app's data (a zip file)."""

import tempfile
from pathlib import Path

from fastapi import APIRouter, Header, Request

from corewishlib.exceptions import BusinessException
from corewishlib.responses import success_response

from secondme.application.data_import.commands.import_data import ImportDataCommand

router = APIRouter(prefix="/system", tags=["system"])
MAX_BYTES = 1024 * 1024 * 1024


@router.post("/import-data")
async def import_data(request: Request, x_import_proof: str = Header(default="")):
    container = request.app.state.container
    await container.data_importer.check_empty()  # refuse before reading a large body
    with tempfile.TemporaryDirectory() as folder:
        file, size = Path(folder) / "data.zip", 0
        with file.open("wb") as out:
            async for chunk in request.stream():
                size += len(chunk)
                if size > MAX_BYTES:
                    raise BusinessException("The data is larger than 1 GB")
                out.write(chunk)
        data = await container.mediator.send(ImportDataCommand(file=str(file), proof=x_import_proof))
    return success_response(message="Data imported", data=data)
