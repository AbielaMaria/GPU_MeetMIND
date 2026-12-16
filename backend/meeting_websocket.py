"""
Vidatha - Record-then-process WebSocket

Flow:

Browser microphone
    |
    v
PCM16 mono 16 kHz
    |
    v
FastAPI WebSocket
    |
    v
Complete WAV recording
    |
    v
Parrotlet-A 2.5 Pro
    |
    v
Complete transcript
    |
    v
Frontend displays transcript

Recording continues until the user clicks "Stop Recording".

Speaker diarization: DISABLED
Recording duration: NO AUTOMATIC LIMIT
"""

import sys
import asyncio
import json
import uuid
import wave
from pathlib import Path
import logging

logger = logging.getLogger("meetmind.websocket")

# Prevent Windows console encoding errors from interrupting processing.
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(errors="backslashreplace")

if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(errors="backslashreplace")

from fastapi import WebSocket, WebSocketDisconnect

from parrotlet_transcriber_gpu import (
    MODEL_NAME,
    SAMPLE_RATE,
    transcribe_audio,
)


# ============================================================
# PATHS
# ============================================================

BASE_DIR = Path(__file__).resolve().parent

RECORDINGS_DIR = BASE_DIR / "recordings"

RECORDINGS_DIR.mkdir(
    parents=True,
    exist_ok=True,
)


# ============================================================
# AUDIO CONFIGURATION
# ============================================================

CHANNELS = 1

# PCM16 = 2 bytes/sample
SAMPLE_WIDTH = 2


# ============================================================
# SEND JSON MESSAGE
# ============================================================

async def send_message(
    websocket: WebSocket,
    payload: dict,
):
    await websocket.send_text(
        json.dumps(
            payload,
            ensure_ascii=False,
        )
    )


# ============================================================
# SAVE WAV
# ============================================================

def save_wav(
    audio_data: bytes,
    output_path: Path,
):
    with wave.open(
        str(output_path),
        "wb",
    ) as wav:

        wav.setnchannels(
            CHANNELS
        )

        wav.setsampwidth(
            SAMPLE_WIDTH
        )

        wav.setframerate(
            SAMPLE_RATE
        )

        wav.writeframes(
            audio_data
        )


# ============================================================
# WEBSOCKET
# ============================================================

async def meeting_websocket(
    websocket: WebSocket,
    persist=None,
):
    """
    `persist`, when given, is awaited once a recording is transcribed:
    persist(template=..., audio_path=..., transcript=..., duration=...).

    It saves the recording to the user's history (app.py's
    _store_recording) and returns the ids it was saved under,
    which are sent along with the final transcript.
    """

    await websocket.accept()

    # --------------------------------------------------------
    # SESSION STATE
    # --------------------------------------------------------

    meeting_id = str(
        uuid.uuid4()
    )

    # Which template the recording was started in.
    # Supported templates: meeting, doctor, interview.
    current_template = "meeting"

    audio_buffer = bytearray()

    recording = False

    processing = False

    transcript_available = False

    current_transcript = ""

    current_audio_path = None

    current_duration = 0.0

    print()
    print("=" * 70)
    print("VIDATHA - MEETING WEBSOCKET")
    print("=" * 70)

    print(
        "Meeting ID:",
        meeting_id,
    )

    print(
        "ASR:",
        MODEL_NAME,
    )

    print(
        "Audio:",
        f"PCM16 mono {SAMPLE_RATE} Hz",
    )

    print(
        "Recording limit: NONE"
    )

    print(
        "Recording stops only when the user sends STOP."
    )

    print(
        "Speaker diarization: DISABLED"
    )

    print("=" * 70)

    try:

        # ====================================================
        # CONNECTION CONFIRMATION
        # ====================================================

        await send_message(
            websocket,
            {
                "type": "connected",

                "meeting_id": meeting_id,

                "speech_model": MODEL_NAME,

                "sample_rate": SAMPLE_RATE,

                "speaker_diarization": False,

                "recording_limit": None,

                "message":
                    "WebSocket connected. Recording has no automatic time limit.",
            },
        )

        # ====================================================
        # MAIN LOOP
        # ====================================================

        while True:

            message = await websocket.receive()

            # =================================================
            # BROWSER DISCONNECTED
            # =================================================

            if (
                message.get("type")
                == "websocket.disconnect"
            ):

                print(
                    "Browser disconnected."
                )

                break

            # =================================================
            # BINARY AUDIO
            # =================================================

            audio_bytes = message.get("bytes")

            if audio_bytes is not None:

                if recording and not processing:

                    # Every audio packet is accepted
                    # while recording.
                    #
                    # Recording ends only when
                    # the STOP command arrives.

                    audio_buffer.extend(
                        audio_bytes
                    )

                continue

            # =================================================
            # TEXT COMMAND
            # =================================================

            text_message = message.get("text")

            if text_message is None:
                continue

            try:

                command = json.loads(
                    text_message
                )

            except json.JSONDecodeError:

                await send_message(
                    websocket,
                    {
                        "type": "error",

                        "stage": "control",

                        "message":
                            "Invalid JSON control message.",
                    },
                )

                continue

            command_type = command.get(
                "command"
            )

            # =================================================
            # START RECORDING
            # =================================================

            if command_type == "start":

                if recording:

                    await send_message(
                        websocket,
                        {
                            "type": "error",

                            "stage": "recording",

                            "message":
                                "Recording is already active.",
                        },
                    )

                    continue

                if processing:

                    await send_message(
                        websocket,
                        {
                            "type": "error",

                            "stage": "processing",

                            "message":
                                "Previous recording is still being processed.",
                        },
                    )

                    continue

                # ------------------------------------------------
                # NEW RECORDING
                # ------------------------------------------------

                meeting_id = str(
                    uuid.uuid4()
                )

                current_template = (
                    command.get("template")
                    if command.get("template") in (
                        "doctor",
                        "interview",
                    )
                    else "meeting"
                )

                audio_buffer.clear()

                current_transcript = ""

                current_audio_path = None

                current_duration = 0.0

                transcript_available = False

                recording = True

                processing = False

                print()
                print("=" * 70)
                print("RECORDING STARTED")
                print("=" * 70)

                print(
                    "Meeting ID:",
                    meeting_id,
                )

                print(
                    "Recording limit: NONE"
                )

                print(
                    "Waiting for STOP command..."
                )

                print("=" * 70)

                await send_message(
                    websocket,
                    {
                        "type": "recording_started",

                        "meeting_id": meeting_id,

                        "recording_limit": None,

                        "speaker_diarization": False,

                        "message":
                            "Recording started. It will continue until you click Stop.",
                    },
                )

                continue

            # =================================================
            # STOP RECORDING
            # =================================================

            if command_type == "stop":

                if not recording:

                    await send_message(
                        websocket,
                        {
                            "type": "error",

                            "stage": "recording",

                            "message":
                                "No active recording.",
                        },
                    )

                    continue

                # ------------------------------------------------
                # Stop accepting new audio immediately.
                #
                # The complete audio_buffer accumulated since
                # START is preserved and processed by Parrotlet.
                # ------------------------------------------------

                recording = False

                processing = True

                print()
                print("=" * 70)
                print("RECORDING STOPPED BY USER")
                print("=" * 70)

                print(
                    "Received audio bytes:",
                    len(audio_buffer),
                )

                # ------------------------------------------------
                # Tell frontend that STOP was received
                # ------------------------------------------------

                await send_message(
                    websocket,
                    {
                        "type": "recording_stopped",

                        "meeting_id": meeting_id,

                        "message":
                            "Recording stopped. Finalizing audio and starting Parrotlet transcription...",
                    },
                )

                # ------------------------------------------------
                # NO AUDIO
                # ------------------------------------------------

                if not audio_buffer:

                    processing = False

                    await send_message(
                        websocket,
                        {
                            "type": "error",

                            "stage": "recording",

                            "message":
                                "No audio was recorded.",
                        },
                    )

                    continue

                # ------------------------------------------------
                # SAVE WAV
                # ------------------------------------------------

                audio_path = (
                    RECORDINGS_DIR
                    / f"{meeting_id}.wav"
                )

                save_wav(
                    bytes(audio_buffer),
                    audio_path,
                )

                current_audio_path = (
                    audio_path
                )

                current_duration = (
                    len(audio_buffer)
                    /
                    (
                        SAMPLE_RATE
                        *
                        SAMPLE_WIDTH
                    )
                )

                print(
                    "Saved recording:",
                    audio_path,
                )

                print(
                    "Duration:",
                    round(
                        current_duration,
                        2,
                    ),
                    "seconds",
                )

                # ------------------------------------------------
                # PROCESS WITH PARROTLET
                # ------------------------------------------------

                await process_recording(
                    websocket=websocket,
                    meeting_id=meeting_id,
                    audio_path=audio_path,
                    current_duration=current_duration,
                    template=current_template,
                    persist=persist,
                )

                processing = False

                # ------------------------------------------------
                # CLEAR BUFFER AFTER PROCESSING
                # ------------------------------------------------

                audio_buffer.clear()

                continue

            # =================================================
            # CANCEL RECORDING
            # =================================================

            if command_type == "cancel":

                # The user discarded the recording.
                # Drop the audio without transcribing or saving it.

                if recording:

                    recording = False

                    audio_buffer.clear()

                    print()
                    print("=" * 70)
                    print("RECORDING CANCELLED BY USER")
                    print("=" * 70)

                    print(
                        "Meeting ID:",
                        meeting_id,
                    )

                    print(
                        "Audio discarded. Nothing transcribed or saved."
                    )

                    print("=" * 70)

                continue

            # =================================================
            # PING
            # =================================================

            if command_type == "ping":

                await send_message(
                    websocket,
                    {
                        "type": "pong",
                    },
                )

                continue

            # =================================================
            # UNKNOWN COMMAND
            # =================================================

            await send_message(
                websocket,
                {
                    "type": "error",

                    "stage": "control",

                    "message":
                        f"Unknown command: {command_type}",
                },
            )

    # ========================================================
    # WEBSOCKET EXCEPTION HANDLING
    # These handlers must be outside the while loop.
    # ========================================================

    except WebSocketDisconnect:

        logger.info(
            "Vidatha browser disconnected. Meeting ID: %s",
            meeting_id,
        )

    except Exception as exc:

        logger.exception(
            "VIDATHA WEBSOCKET ERROR | Meeting ID: %s",
            meeting_id,
        )

        try:

            await send_message(
                websocket,
                {
                    "type": "error",

                    "stage": "websocket",

                    "message": str(exc),
                },
            )

        except Exception:

            logger.exception(
                "Could not send WebSocket error to frontend."
            )


# ============================================================
# PROCESS RECORDING
# ============================================================

async def process_recording(
    websocket: WebSocket,
    meeting_id: str,
    audio_path: Path,
    current_duration: float,
    template: str = "meeting",
    persist=None,
):

    print()
    print("=" * 70)
    print("PROCESSING RECORDING")
    print("=" * 70)

    print(
        "Audio:",
        audio_path,
    )

    print(
        "Duration:",
        round(
            current_duration,
            2,
        ),
        "seconds",
    )

    # --------------------------------------------------------
    # TELL FRONTEND TRANSCRIPTION STARTED
    # --------------------------------------------------------

    await send_message(
        websocket,
        {
            "type": "processing_started",

            "stage": "transcription",

            "meeting_id": meeting_id,

            "message":
                "Recording complete. Transcribing with Parrotlet...",
        },
    )

    # --------------------------------------------------------
    # PARROTLET
    # --------------------------------------------------------

    try:

        transcription = (
            await asyncio.to_thread(
                transcribe_audio,
                str(audio_path),
            )
        )

    except Exception as exc:

        logger.exception(
            "PARROTLET TRANSCRIPTION ERROR | Meeting ID: %s",
            meeting_id,
        )

        await send_message(
            websocket,
            {
                "type": "error",

                "stage": "transcription",

                "meeting_id": meeting_id,

                "message": str(exc),
            },
        )

        return

    # --------------------------------------------------------
    # GET TRANSCRIPT
    # --------------------------------------------------------

    transcript_text = (
        transcription.get(
            "text",
            "",
        )
        or ""
    ).strip()

    print()
    print("=" * 70)
    print("PARROTLET TRANSCRIPTION COMPLETE")
    print("=" * 70)

    print(
        transcript_text
    )

    print("=" * 70)

    duration = transcription.get(
        "duration",
        current_duration,
    )

    # --------------------------------------------------------
    # SAVE TO HISTORY
    # --------------------------------------------------------

    saved = {}

    if persist is not None:

        try:

            saved = await persist(
                template=template,
                audio_path=audio_path,
                transcript=transcript_text,
                duration=duration,
            ) or {}

        except Exception:

            logger.exception(
                "Could not save the live recording to history."
            )

    # --------------------------------------------------------
    # SEND FINAL TRANSCRIPT
    # --------------------------------------------------------

    await send_message(
        websocket,
        {
            "type": "final_transcript",

            "meeting_id": meeting_id,

            "transcript": transcript_text,

            "segments": transcription.get(
                "segments",
                [],
            ),

            "duration": duration,

            "speech_model": MODEL_NAME,

            "speaker_diarization": False,

            "final": True,

            "template": template,

            "saved_meeting_id": saved.get(
                "meeting_id"
            ),

            "consultation_id": saved.get(
                "consultation_id"
            ),

            "interview_id": saved.get(
                "interview_id"
            ),

            "has_audio": bool(
                saved.get("has_audio")
            ),
        },
    )

    # --------------------------------------------------------
    # TRANSCRIPT READY
    # --------------------------------------------------------

    await send_message(
        websocket,
        {
            "type": "transcript_ready",

            "meeting_id": meeting_id,

            "message": (
                (
                    "Transcript complete. "
                    "You can now generate the prescription."
                    if template == "doctor"
                    else
                    "Transcript complete. "
                    "You can now evaluate the interview."
                    if template == "interview"
                    else
                    "Transcript complete. "
                    "You can now create the meeting summary."
                )
                if transcript_text
                else
                "Transcription completed, but no text was detected."
            ),

            "can_create_summary": bool(
                transcript_text
            ),
        },
    )

    print()
    print("=" * 70)
    print("TRANSCRIPT READY")
    print("=" * 70)

    print(
        transcript_text
    )

    print("=" * 70)

