UUID = time@cyborgcode.github.io
SRC = $(UUID)
DEST = $(HOME)/.local/share/gnome-shell/extensions/$(UUID)
ZIP = $(UUID).shell-extension.zip

.PHONY: all schemas zip install link uninstall sounds lint clean

all: schemas

schemas:
	glib-compile-schemas $(SRC)/schemas

sounds:
	python3 tools/make-sounds.py $(SRC)/sounds

# Package for extensions.gnome.org or for `gnome-extensions install`.
zip: schemas
	rm -f $(ZIP)
	cd $(SRC) && zip -qr ../$(ZIP) .

install: zip
	-gnome-extensions uninstall kairos@cyborgcode.github.io 2>/dev/null  # the app's former name
	gnome-extensions install --force $(ZIP)
	@echo "Installed. Log out and back in (Wayland) or press Alt+F2, r (X11), then run:"
	@echo "  gnome-extensions enable $(UUID)"

# Development: symlink the source folder so edits apply after a re-login.
link: schemas
	mkdir -p $(dir $(DEST))
	ln -sfn $(CURDIR)/$(SRC) $(DEST)

uninstall:
	gnome-extensions uninstall $(UUID) || rm -rf $(DEST)

lint:
	for f in $(SRC)/*.js; do node --check "$$f" || exit 1; done

clean:
	rm -f $(ZIP) $(SRC)/schemas/gschemas.compiled
