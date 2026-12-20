-- Starter items (generated from items.json). Safe to re-run: existing slugs are skipped.
-- Screws, glue and sandpaper come from the Shop Signs slides and the Monthly Shop Squawk Check.
INSERT OR IGNORE INTO items (slug,name,kind,area,make,model,manual_url,info_url,notes,options,sort) VALUES
('table-saw','Jet Hybrid Table Saw','machine','Woodshop','JET','JPS-10TS (ProShop)','https://www.manualslib.com/manual/285904/Jet-Jps-10ts.html','https://bkindustrial.art/tools/table-saw/',NULL,NULL,10),
('chopsaw','Bosch Sliding Miter Saw','machine','Woodshop','Bosch','GCM12SD','https://www.boschtools.com/us/en/products/gcm12sd-060166501C','https://bkindustrial.art/tools/chopsaw/',NULL,NULL,20),
('bandsaw','14-Inch Bandsaw','machine','Woodshop','Delta','28-206','https://www.manualslib.com/manual/1068156/Delta-28-206.html','https://bkindustrial.art/tools/bandsaw/',NULL,NULL,30),
('jointer','Wadkin Bursgreen Jointer','machine','Woodshop','Wadkin Bursgreen','9BFT','https://www.wadkin.com/archive%20pdfs/Wadkin%20BFT%209%20inch%20Planer%20Manual%20Parts%20List.pdf','https://bkindustrial.art/tools/jointer/',NULL,NULL,40),
('thickness-planer','DeWalt DW735 Thickness Planer','machine','Woodshop','DeWalt','DW735','https://assets.dewalt.com/GLOBALBOM/QU/DW735/20/Instruction_Manual/EN/N486408_DW735_NA.326144.pdf','https://bkindustrial.art/tools/thickness-planer/',NULL,NULL,50),
('drill-press','Craftsman 20-Inch Drill Press','machine','Woodshop','Craftsman','137.229201','https://c.searspartsdirect.com/doc/L0803566','https://bkindustrial.art/tools/drill-press/',NULL,NULL,60),
('wood-lathe','Wood Lathe','machine','Woodshop',NULL,NULL,NULL,'https://bkindustrial.art/tools/wood-lathe/',NULL,NULL,70),
('cnc-router','X-Carve CNC Router','machine','Digital','Inventables','X-Carve','https://inventables.gitbook.io/x-carve-assembly/~gitbook/pdf','https://bkindustrial.art/tools/cnc-router/',NULL,NULL,80),
('laser-cutter','OMTech 100W CO2 Laser','machine','Digital','OMTech','AF2440-100','https://cdn.shopify.com/s/files/1/0280/0012/4993/files/AF2440-100.pdf','https://bkindustrial.art/tools/laser-cutter/','Settings guide: https://bkindustrial.art/tools/laser-settings/',NULL,90),
('milling-machine','Grizzly 7x27 Mill','machine','Metal shop','Grizzly','G0759','https://cdn0.grizzly.com/manuals/g0759_m.pdf','https://bkindustrial.art/tools/milling-machine/',NULL,NULL,100),
('metal-lathe','6x18 Metal Lathe','machine','Metal shop',NULL,NULL,NULL,'https://bkindustrial.art/tools/metal-lathe/',NULL,NULL,110),
('pedestal-grinder','6-Inch Pedestal Grinder','machine','Metal shop',NULL,NULL,NULL,'https://bkindustrial.art/tools/pedestal-grinder/',NULL,NULL,120),
('angle-grinder','Angle Grinders','machine','Metal shop','Makita / Ryobi',NULL,NULL,'https://bkindustrial.art/tools/angle-grinder/',NULL,NULL,130),
('welding-bench','Welding Bench','machine','Metal shop',NULL,NULL,NULL,'https://bkindustrial.art/tools/welding-bench/',NULL,NULL,140),
('hand-tool-bench','Ulmia Woodworking Bench','machine','Bench room','Ulmia',NULL,NULL,'https://bkindustrial.art/tools/hand-tool-bench/',NULL,NULL,150),
('air-cleaner','Air Cleaners & Filtration','machine','Whole shop','WEN','3410','https://cdn.shopify.com/s/files/1/0012/0350/3168/files/3410.manual.20200526.pdf','https://bkindustrial.art/tools/air-cleaner/',NULL,NULL,160),
('other','Something else','machine','Anywhere',NULL,NULL,NULL,NULL,'Use this for anything not on a label: a building issue, dust collection, lights, a leak.',NULL,170),
('screws','Screws','supply','Hardware',NULL,NULL,NULL,NULL,'Shared resource. The shop stocks three sizes.','#8 x 1-1/4" Torx
#9 x 2-1/2" Torx
#10 x 3-1/2" Torx',180),
('wood-glue','Wood glue (Titebond)','supply','Woodshop',NULL,NULL,NULL,NULL,'Working bottles are in the shop and refills are in the red cabinet. Don''t throw out empty bottles.','Titebond I (Original)
Titebond II
Titebond III',190),
('sandpaper','Sandpaper','supply','Woodshop',NULL,NULL,NULL,NULL,'Use partial sheets before opening or cutting new ones.','60 grit
80 grit
100 grit
120 grit
150 grit
180 grit
220 grit',200),
('shop-vac-bags','Shop vac bags','supply','Whole shop',NULL,NULL,NULL,NULL,'All shop vacs should have bags.',NULL,210);
