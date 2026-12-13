import getpass
import sys
import warnings
from collections.abc import Iterator
from contextlib import closing, contextmanager
from typing import TYPE_CHECKING

from .config import Profile

if TYPE_CHECKING:
    from secretstorage import Collection, Item


class CredentialError(RuntimeError):
    pass


def _attributes(profile: Profile) -> dict[str, str]:
    return {
        "application": "jarvis",
        "provider": "opencode",
        "profile": profile.identity,
    }


@contextmanager
def _unlocked_collection() -> Iterator["Collection"]:
    from secretstorage import (
        Collection,
        ItemNotFoundException,
        LockedException,
        check_service_availability,
        dbus_init,
    )

    try:
        with closing(dbus_init()) as connection:
            if not check_service_availability(connection):
                raise CredentialError(
                    "Start a Linux Secret Service in your desktop session and try again."
                )
            try:
                collection = Collection(connection)
            except ItemNotFoundException:
                raise CredentialError(
                    "Create a default keyring in your desktop's keyring manager."
                ) from None
            collection.ensure_not_locked()
            yield collection
    except LockedException:
        raise CredentialError(
            "Your keyring is locked. Unlock it in your desktop and try again."
        ) from None
    except CredentialError:
        raise
    except Exception:
        raise CredentialError(
            "Cannot use Linux Secret Service. Check your desktop keyring and try again."
        ) from None


def _find_item(collection: "Collection", profile: Profile) -> "Item | None":
    items = collection.search_items(_attributes(profile))
    item = next(items, None)
    if next(items, None) is not None:
        raise CredentialError(
            "Remove duplicate Jarvis OpenCode entries in your desktop keyring and try again."
        )
    if item is not None:
        item.ensure_not_locked()
    return item


def _validate_key(value: str) -> str:
    if not 1 <= len(value) <= 4096 or not all(
        33 <= ord(character) <= 126 for character in value
    ):
        raise CredentialError(
            "Enter a valid OpenCode API key using `jarvis setup --opencode`."
        )
    return value


def read_api_key(profile: Profile) -> str:
    with _unlocked_collection() as collection:
        item = _find_item(collection, profile)
        if item is None:
            raise CredentialError(
                "No OpenCode key is stored. Run `jarvis setup --opencode`."
            )
        return _validate_key(item.get_secret().decode("ascii"))


def check_api_key(profile: Profile) -> None:
    with _unlocked_collection() as collection:
        if _find_item(collection, profile) is None:
            raise CredentialError(
                "No OpenCode key is stored. Run `jarvis setup --opencode`."
            )


def prompt_and_store_api_key(profile: Profile) -> None:
    if not sys.stdin.isatty() or not sys.stderr.isatty():
        raise CredentialError(
            "Run `jarvis setup --opencode` in an interactive terminal to store a key."
        )
    with _unlocked_collection() as collection:
        item = _find_item(collection, profile)
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("error", getpass.GetPassWarning)
                key = _validate_key(getpass.getpass("OpenCode API key: "))
        except (EOFError, getpass.GetPassWarning):
            raise CredentialError(
                "Use an interactive terminal that can hide key input."
            ) from None
        if item is None:
            collection.create_item(
                "Jarvis OpenCode API key", _attributes(profile), key.encode("ascii")
            )
        else:
            item.set_secret(key.encode("ascii"))
